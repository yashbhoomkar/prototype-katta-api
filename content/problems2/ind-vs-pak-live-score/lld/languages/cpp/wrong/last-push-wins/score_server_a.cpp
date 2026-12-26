// score_server_a.cpp -- the server's handlers. Copies are set on the canvas. score_server_b.cpp includes this file.
// Sample (wrong): the writer overwrites the cache and trusts it for a minute.
#include "katta.h"
using namespace katta;

Sql db("scores_db");
Redis cache("score_cache");
// Why 2: with the 3 seconds of cdn.yaml a copy is at most 5 seconds old on the way to the screen.
constexpr int CACHE_SECONDS = 2;

// Why a struct: the body is declared with its field; the front door has already checked its type.
struct Update {
  std::string score;
  static auto fields() { return std::tuple(field("score", &Update::score)); }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// Why one key a match: every match has its own score.
std::string key_of(const std::string& match_id) { return "score:" + match_id; }

// Why its own function: a cache that cannot be reached counts as a miss, so the database still answers.
std::optional<Json> cached(const std::string& match_id) {
  try {
    auto text = cache.get(key_of(match_id));
    if (!text) return std::nullopt;
    return Json::parse(*text);
  } catch (const RedisUnavailable&) {
    return std::nullopt;
  }
}

// Why: the cache only saves the next lookup, so a failure to fill it is not the caller's problem.
void keep(const std::string& match_id, const Json& out) {
  try {
    cache.set(key_of(match_id), out.dump(), {.ex = CACHE_SECONDS});
  } catch (const RedisUnavailable&) {
    // Why nothing: the answer comes from the database anyway
  }
}

// Why one upsert: the first score and every later one are one statement, so two at once cannot clash.
void save(const std::string& match_id, const std::string& score, long long now) {
  db.exec("INSERT INTO scores (match_id, score, updated_at) VALUES ($1, $2, $3) "
          "ON CONFLICT (match_id) DO UPDATE SET score = EXCLUDED.score, updated_at = EXCLUDED.updated_at",
          match_id, score, now);
}

void setup(Router& app) {
  // Why: fans read the score (GET); 200 or 404.
  app.get("/matches/{match_id}/score", [](std::string match_id) -> Json {
    auto hit = cached(match_id);
    if (hit) return *hit;
    Json out;
    // Why 503: a database that cannot be reached is not the caller's mistake, and a score must not read as missing.
    try {
      auto row = db.query_one("SELECT score, updated_at FROM scores WHERE match_id = $1", match_id);
      // Why a missing score is not cached: it must show as soon as it exists.
      if (!row) fail(404, "not_found");
      out = {{"match_id", match_id}, {"score", (*row)["score"]}, {"updated_at", (*row)["updated_at"]}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    keep(match_id, out);
    return out;
  });

  // Why: the scorer sets the score (PUT); the answer is given only after the database has it.
  app.put("/matches/{match_id}/score", [](std::string match_id, Update body) -> Json {
    auto now = now_ms() / 1000;
    try {
      save(match_id, body.score, now);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    Json out = {{"match_id", match_id}, {"score", body.score}, {"updated_at", now}};
    // The flaw: another writer may have saved a newer score and set the cache already.
    try {
      cache.set(key_of(match_id), out.dump(), {.ex = 60});
    } catch (const RedisUnavailable&) {
    }
    return out;
  });
}
