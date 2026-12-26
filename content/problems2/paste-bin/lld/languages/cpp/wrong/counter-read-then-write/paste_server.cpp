// paste_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (wrong): the next id is read from the table and then written.
#include <algorithm>

#include "katta.h"
using namespace katta;

Sql db("pastes_db");
Redis cache("paste_cache");
// Why 1 day: the longest the problem lets a copy keep a paste; a paste is opened again and again in its first day.
constexpr int CACHE_SECONDS = 24 * 60 * 60;
// Why the problem's own limits: 400 and 413 must be given exactly at them.
constexpr int ID_MAX = 32;
constexpr int BODY_MAX = 10000;
// Why a struct: the body is declared with its field; the front door has already checked its type.
struct CreatePaste {
  std::string body;
  static auto fields() { return std::tuple(field("body", &CreatePaste::body)); }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// The number of letters. Why not size(): one letter of UTF-8 can take several bytes.
long letters(const std::string& text) {
  return std::count_if(text.begin(), text.end(), [](char c) { return (c & 0xC0) != 0x80; });
}

// Why its own function: a cache that cannot be reached counts as a miss, so the database still answers.
std::optional<std::string> cached(const std::string& paste_id) {
  try {
    return cache.get(paste_id);
  } catch (const RedisUnavailable&) {
    return std::nullopt;
  }
}

// Why: the cache only saves the next lookup, so a failure to fill it is not the caller's problem.
void keep(const std::string& paste_id, const std::string& text) {
  try {
    cache.set(paste_id, text, {.ex = CACHE_SECONDS});
  } catch (const RedisUnavailable&) {
    // Why nothing: the answer comes from the database anyway
  }
}

// The flaw: two servers read the same highest number and both write the next one.
std::string save(const std::string& text) {
  auto row = db.query_one("SELECT n FROM pastes ORDER BY n DESC LIMIT 1");
  long long n = row ? row->get<long long>("n") + 1 : 1;
  auto paste_id = "p" + std::to_string(n);
  db.exec("INSERT INTO pastes (id, n, body) VALUES ($1, $2, $3) ON CONFLICT (id) DO UPDATE SET body = EXCLUDED.body",
          paste_id, n, text);
  return paste_id;
}

void setup(Router& app) {
  // Why: teammates open a paste (GET /pastes/{id}); 200, 400 or 404.
  app.get("/pastes/{id}", [](std::string id) -> Json {
    if (letters(id) > ID_MAX) fail(400, "invalid_id");
    auto hit = cached(id);
    if (hit) return {{"id", id}, {"body", *hit}};
    std::string text;
    // Why 503: a database that cannot be reached is not the caller's mistake, and a paste must not read as missing.
    try {
      auto row = db.query_one("SELECT body FROM pastes WHERE id = $1", id);
      // Why a missing id is not cached: nothing is gained, ids are picked by the service.
      if (!row) fail(404, "not_found");
      text = row->get<std::string>("body");
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    keep(id, text);
    return {{"id", id}, {"body", text}};
  });

  // Why: engineers save a text and get its id (POST /pastes); 200, 400 or 413.
  app.post("/pastes", [](CreatePaste body) -> Json {
    const auto& text = body.body;
    // Why before anything is kept: a refused text must store nothing.
    if (text.empty()) fail(400, "empty_body");
    if (letters(text) > BODY_MAX) fail(413, "too_large");
    try {
      return {{"id", save(text)}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });
}
