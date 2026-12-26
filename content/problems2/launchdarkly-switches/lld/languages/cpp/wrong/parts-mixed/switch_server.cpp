// switch_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (wrong): Writes the percent in two steps.
#include "katta.h"
using namespace katta;

Sql db("switch_db");
Redis cache("switch_cache");
// Why 5: a change must be active within 10 seconds.
constexpr int CACHE_S = 5;

// Why a struct: the body is declared here; the front door has already checked its types.
struct Switch {
  int percent;
  static auto fields() { return std::tuple(field("percent", &Switch::percent)); }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// A number from 0 to 99 that never changes for this pair. Why the name too: two switches pick other people.
int bucket(const std::string& name, const std::string& person_id) {
  std::string pair = "[" + Json(name).dump() + ", " + Json(person_id).dump() + "]";
  // Why 16 signs: they are the first 8 bytes of the digest.
  return static_cast<int>(std::stoull(sha256(pair).substr(0, 16), nullptr, 16) % 100);
}

// The percent, or nothing if there is no such switch.
std::optional<int> percent_of(const std::string& name) {
  std::optional<std::string> kept;
  try {
    kept = cache.get("switch:" + name);
  } catch (const RedisError&) {
    // Why nothing to do: without the cache the database still answers.
  }
  if (kept) return std::stoi(*kept);
  auto row = db.query_one("SELECT percent FROM switches WHERE name = $1", name);
  if (!row) return std::nullopt;
  int percent = row->get<int>("percent");
  try {
    cache.set("switch:" + name, percent, {.ex = CACHE_S});
  } catch (const RedisError&) {
    // Why nothing to do: the answer is already there.
  }
  return percent;
}

void setup(Router& app) {
  // Why: one statement replaces the percent; 200 or 400.
  app.put("/switches/{name}", [](std::string name, Switch body) -> Json {
    if (body.percent < 0 || body.percent > 100) fail(400, "invalid_percent");
    try {
      // The flaw: two writes, so another change can come between them and the two percents add up.
      db.exec("INSERT INTO switches (name, percent) VALUES ($1, 0) "
              "ON CONFLICT (name) DO UPDATE SET percent = 0", name);
      db.exec("UPDATE switches SET percent = percent + $1 WHERE name = $2", body.percent, name);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"percent", body.percent}};
  });

  // Why nothing is saved for the person: the pair alone says on which side they are.
  app.get("/switches/{name}/people/{person_id}", [](std::string name, std::string person_id) -> Json {
    std::optional<int> percent;
    try {
      percent = percent_of(name);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    if (!percent) fail(404, "not_found");
    return {{"on", *percent <= 100 && bucket(name, person_id) < *percent}};
  });
}
