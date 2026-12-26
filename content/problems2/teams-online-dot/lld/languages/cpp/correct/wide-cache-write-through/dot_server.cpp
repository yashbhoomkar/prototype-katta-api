// dot_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (correct): a wide-column store, with a cache that each report writes and each question reads first.
#include <map>

#include "katta.h"
using namespace katta;

Cql db("dot_rows");
Redis cache("dot_cache");
// Why 20 s, the time between two reports: a cache entry that missed a report is wrong for no longer than that.
constexpr int CACHE_S = 20;
// Why 60 s: the dot is grey after that long without a report.
constexpr long long ONLINE_S = 60;
// Why 100: the most ids in one question.
constexpr std::size_t MAX_IDS = 100;

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// The people asked for, as text. Why before any store: a question that is too long costs nothing.
std::vector<std::string> asked(const Json& body) {
  Json ids = body.value("ids", Json::array());
  if (ids.size() > MAX_IDS) fail(400, "too_many_ids");
  std::vector<std::string> out;
  for (const Json& id : ids) out.push_back(id.is_string() ? id.get<std::string>() : id.dump());
  return out;
}

// One entry for each id, in the order asked. Why no last_seen for a person never seen: there is no time to show.
Json answer(const std::vector<std::string>& ids, std::map<std::string, long long>& seen) {
  long long now = now_ms();
  Json people = Json::array();
  for (const std::string& person_id : ids) {
    long long at = seen[person_id];
    Json entry = {{"person_id", person_id}, {"online", at && now - at < ONLINE_S * 1000}};
    if (at) entry["last_seen"] = at / 1000;
    people.push_back(entry);
  }
  return {{"people", people}};
}

// Why IF: `now` is taken before the write, so a slow report could land after a newer one; only a newer time is
// written. Why the insert: the condition is never met for a person without a row.
void save(const std::string& person_id, long long now) {
  const std::string newer = "UPDATE seen SET at_ms = ? WHERE person_id = ? IF at_ms < ?";
  auto row = db.query_one(newer, now, person_id, now);
  // Why: nothing more to do if it was written, or if the row holds a time as new as ours.
  Json was = row ? row->json() : Json::object();
  if (was.value("[applied]", true) || (was.contains("at_ms") && !was["at_ms"].is_null())) return;
  if (!db.exec("INSERT INTO seen (person_id, at_ms) VALUES (?, ?) IF NOT EXISTS", person_id, now)) {
    // Why again: another first report made the row in between, and ours may be the newer one.
    db.exec(newer, now, person_id, now);
  }
}

// Writes the time to the cache and keeps the newest one. Why set_get: the write answers with what it replaced, and a
// newer time replaced by ours is written back, again until nothing newer was replaced.
void put_newest(const std::string& person_id, long long at) {
  while (true) {
    auto old = cache.set_get("seen:" + person_id, at, {.ex = CACHE_S});
    if (!old || std::stoll(*old) <= at) return;
    at = std::stoll(*old);
  }
}

// Reads one person from the table and fills the cache. Why nx: a report may have written a newer time meanwhile.
// Why 0 is kept for a person never seen: the next question then stops at the cache.
long long load(const std::string& person_id) {
  auto row = db.query_one("SELECT at_ms FROM seen WHERE person_id = ?", person_id);
  long long at = row ? row->get<long long>("at_ms") : 0;
  try {
    cache.set("seen:" + person_id, at, {.ex = CACHE_S, .nx = true});
  } catch (const RedisError&) {
    // Why nothing to do: the answer is right without the cache.
  }
  return at;
}

void setup(Router& app) {
  // Why the table first: the cache may be emptied at any time, and the table must then hold the truth.
  app.put("/people/{person_id}/here", [](std::string person_id) -> Json {
    long long now = now_ms();
    try {
      save(person_id, now);
    } catch (const CqlError&) {
      fail(503, "unavailable");
    }
    try {
      put_newest(person_id, now);
    } catch (const RedisError&) {
      // Why nothing to do: the report is saved; an old entry in the cache runs out by itself.
    }
    return {{"online", true}};
  });

  // Why one MGET: all asked people in one round trip; only those missing are read from the table.
  app.post("/people/online", [](Json body) -> Json {
    std::vector<std::string> ids = asked(body);
    std::map<std::string, long long> seen;
    if (ids.empty()) return answer(ids, seen);
    std::vector<std::string> keys;
    for (const std::string& id : ids) keys.push_back("seen:" + id);
    std::vector<std::optional<std::string>> cached(ids.size());
    try {
      cached = cache.mget(keys);
    } catch (const RedisError&) {
      // Why nothing to do: every person is then read from the table.
    }
    try {
      for (std::size_t i = 0; i < ids.size(); ++i) seen[ids[i]] = cached[i] ? std::stoll(*cached[i]) : load(ids[i]);
    } catch (const CqlError&) {
      fail(503, "unavailable");
    }
    return answer(ids, seen);
  });
}
