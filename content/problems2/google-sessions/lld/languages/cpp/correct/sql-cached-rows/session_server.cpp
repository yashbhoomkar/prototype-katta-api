// session_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (correct): SQL; a row for each session; a check is kept in a cache for 4 seconds.
#include "katta.h"
using namespace katta;

Sql db("session_db");
Redis cache("session_cache");
// Why 30 days: a session ends after this long without use.
constexpr long long IDLE_S = 30 * 24 * 60 * 60;
// Why one hour: the last use is written at most this often, so a session may end up to an hour early.
constexpr long long TOUCH_S = 60 * 60;
// Why 4 seconds: an ended token may work for 5 seconds at the most.
constexpr int CACHE_S = 4;

// Why a struct: the body is declared with its limits; the front door has already checked them.
struct SignIn {
  std::string device;
  static auto fields() { return std::tuple(field("device", &SignIn::device).length(1, 64)); }
};

// The answer for a token that does not work.
[[noreturn]] void signed_out() { throw HttpError(401, {{"error", "signed_out"}}); }

// The answer when a store call failed.
[[noreturn]] void unavailable() { throw HttpError(503, {{"error", "unavailable"}}); }

// The time in whole seconds.
long long now_s() { return now_ms() / 1000; }

// The kept answer of a check, or nothing.
std::optional<Json> cached(const std::string& token) {
  try {
    auto kept = cache.get("session:" + token);
    if (!kept) return std::nullopt;
    return Json::parse(*kept);
  } catch (const RedisError&) {
    return std::nullopt;  // Why: without the cache the store still answers
  }
}

// Why for 4 seconds only: also a kept answer that was filled during a sign-out runs out in time.
void keep(const std::string& token, const Json& answer) {
  try {
    cache.set("session:" + token, answer.dump(), {.ex = CACHE_S});
  } catch (const RedisError&) {
    // Why nothing: the answer is already there
  }
}

// Why: an ended token then stops at once; if this fails it stops when the kept answer runs out.
void forget(const std::vector<std::string>& tokens) {
  if (tokens.empty()) return;
  std::vector<std::string> keys;
  for (const auto& token : tokens) keys.push_back("session:" + token);
  try {
    cache.del(keys);
  } catch (const RedisError&) {
    // Why nothing: the end is saved in the store
  }
}

// Why a second try: a check that fails only once would not count as a use, and an unused session ends.
template <class Call> auto twice(Call call) {
  try {
    return call();
  } catch (const DbUnavailable&) {
    return call();
  }
}

void setup(Router& app) {
  // Why: a new session with a token nobody can guess; 201.
  app.post("/people/{person_id}/sessions", 201, [](std::string person_id, SignIn body) -> Json {
    auto token = random_id(24);
    try {
      db.exec("INSERT INTO sessions (token, person_id, device, used_at, ended) VALUES ($1, $2, $3, $4, FALSE)",
              token, person_id, body.device, now_s());
    } catch (const DbUnavailable&) {
      unavailable();
    }
    return {{"token", token}};
  });

  // Why from the cache first: every request of every app asks this.
  app.get("/sessions/{token}", [](std::string token) -> Json {
    auto kept = cached(token);
    if (kept) return *kept;
    auto now = now_s();
    Json answer;
    try {
      auto row = twice([&] {
        return db.query_one("SELECT person_id, device, used_at, ended FROM sessions WHERE token = $1", token);
      });
      if (!row || row->get<bool>("ended") || now - row->get<long long>("used_at") >= IDLE_S) signed_out();
      // Why only after an hour: a write at every check would be far too many.
      if (now - row->get<long long>("used_at") >= TOUCH_S) {
        twice([&] { return db.exec("UPDATE sessions SET used_at = $1 WHERE token = $2", now, token); });
      }
      answer = {{"person_id", (*row)["person_id"]}, {"device", (*row)["device"]}};
    } catch (const DbUnavailable&) {
      unavailable();
    }
    keep(token, answer);
    return answer;
  });

  // Why: one device is signed out; 200 also for an unknown token.
  app.del("/sessions/{token}", [](std::string token) -> Json {
    try {
      db.exec("UPDATE sessions SET ended = TRUE WHERE token = $1", token);
    } catch (const DbUnavailable&) {
      unavailable();
    }
    forget({token});
    return {{"signed_out", true}};
  });

  // Why one statement: every session of this moment is ended and counted in one step.
  app.del("/people/{person_id}/sessions", [](std::string person_id) -> Json {
    std::vector<std::string> tokens;
    try {
      for (const auto& row : db.query("UPDATE sessions SET ended = TRUE WHERE person_id = $1 AND ended = FALSE "
                                      "AND used_at > $2 RETURNING token", person_id, now_s() - IDLE_S)) {
        tokens.push_back(row.get<std::string>("token"));
      }
    } catch (const DbUnavailable&) {
      unavailable();
    }
    forget(tokens);
    return {{"signed_out_count", tokens.size()}};
  });
}
