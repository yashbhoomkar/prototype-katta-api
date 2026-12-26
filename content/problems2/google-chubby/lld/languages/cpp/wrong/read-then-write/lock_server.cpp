// lock_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (wrong): Looks whether it is free first and writes later.
#include "katta.h"
using namespace katta;

Sql db("lock_db");
// Why 300: the longest holding of the problem, so a crashed owner blocks the others for 5 minutes at most.
constexpr int MAX_SECONDS = 300;

// Why a map: the bodies are looked at field by field, to answer a wrong value with the problem's own error.
using Body = std::map<std::string, Json>;

// What a new holding gets: its number and its end.
struct Holding {
  long long number;
  long long end;
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// One value of the body, null when it is not there.
Json member(const Body& body, const std::string& key) {
  auto found = body.find(key);
  return found == body.end() ? Json() : found->second;
}

// Why before the database: a wrong value needs no row.
int check_seconds(const Json& seconds) {
  if (!seconds.is_integer() || seconds.get<long long>() < 1 || seconds.get<long long>() > MAX_SECONDS)
    fail(400, "invalid_seconds");
  return seconds.get<int>();
}

// Takes the lock if it is free, or gives nothing.
std::optional<Holding> take(const std::string& name, const std::string& owner, int seconds) {
  // The flaw: no transaction, so the lock of the row ends with the SELECT and two requests can both find it free.
  // Why an insert first: only an existing row can be locked, and a new name has none.
  db.exec("INSERT INTO locks (name, owner, number, until_ms) VALUES ($1, '', 0, 0) ON CONFLICT (name) DO NOTHING",
          name);
  auto row = db.query_one("SELECT number, until_ms FROM locks WHERE name = $1 FOR UPDATE", name);
  // Why read after the row is locked: a request may have waited for the lock of the row.
  const long long now = now_ms();
  if (row->get<long long>("until_ms") > now) return std::nullopt;
  const Holding got{row->get<long long>("number") + 1, now + seconds * 1000LL};
  db.exec("UPDATE locks SET owner = $1, number = $2, until_ms = $3 WHERE name = $4", owner, got.number, got.end, name);
  return got;
}

// Sets the end of the holding with this number, or gives it back with no seconds. Nothing if it is lost.
std::optional<long long> change(const std::string& name, const Json& number, std::optional<int> seconds) {
  auto tx = db.begin();
  auto row = tx.query_one("SELECT number, until_ms FROM locks WHERE name = $1 FOR UPDATE", name);
  const long long now = now_ms();
  // Why both: an old owner has an old number, and an ended lock cannot be woken.
  if (!row || (*row)["number"] != number || row->get<long long>("until_ms") <= now) return std::nullopt;
  const long long end = seconds ? now + *seconds * 1000LL : 0;
  tx.exec("UPDATE locks SET until_ms = $1 WHERE name = $2", end, name);
  tx.commit();
  return end;
}

void setup(Router& app) {
  // Why 409 held also for the same owner: a second copy with the same name must not get in.
  app.post("/locks/{name}", 201, [](std::string name, Body body) -> Json {
    const int seconds = check_seconds(member(body, "seconds"));
    const Json owner = body.contains("owner") ? body.at("owner") : Json("");
    try {
      auto got = take(name, owner.is_string() ? owner.get<std::string>() : owner.dump(), seconds);
      if (!got) fail(409, "held");
      return {{"number", got->number}, {"until", got->end / 1000}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });

  // Why the number: it names one holding, not only the name of the lock.
  app.put("/locks/{name}", [](std::string name, Body body) -> Json {
    const int seconds = check_seconds(member(body, "seconds"));
    try {
      auto end = change(name, member(body, "number"), seconds);
      if (!end) fail(409, "lost");
      return {{"until", *end / 1000}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });

  // Why the row stays: it remembers the last number of the name.
  app.del("/locks/{name}", [](std::string name, Body body) -> Json {
    try {
      if (!change(name, member(body, "number"), std::nullopt)) fail(409, "lost");
      return {{"released", true}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });
}
