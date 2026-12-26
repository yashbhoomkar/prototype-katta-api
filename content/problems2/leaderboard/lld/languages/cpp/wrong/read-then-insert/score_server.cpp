// score_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (wrong): the row is read first and then inserted or updated.
#include "katta.h"
using namespace katta;

Sql db("scores_db");
Redis cache("list_cache");
// Why 100: the length of a top list.
constexpr int LIST_SIZE = 100;
// Why 4 s: a list may be 5 seconds old; the second left over is for a replica that is behind.
constexpr int LIST_SECONDS = 4;

// Why a struct: the body is declared, and the front door has already checked its types.
struct Score {
  std::string player_id;
  long long score;
  static auto fields() { return std::tuple(field("player_id", &Score::player_id), field("score", &Score::score)); }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// Why its own function: a database that cannot be reached gives 503, never a wrong answer.
template <class... Values> std::vector<Row> run(Text statement, const Values&... values) {
  try {
    return db.query(statement, values...);
  } catch (const DbUnavailable&) {
    fail(503, "unavailable");
  }
}

// Why its own function: a cache that cannot be reached counts as a miss, so the database still answers.
std::optional<std::string> cached(const std::string& key) {
  try {
    return cache.get(key);
  } catch (const RedisUnavailable&) {
    return std::nullopt;
  }
}

// Why: the cache only saves the next query, so a failure to fill it is not the caller's problem.
void keep(const std::string& key, const std::string& value) {
  try {
    cache.set(key, value, {.ex = LIST_SECONDS});
  } catch (const RedisUnavailable&) {
    // Why nothing: the answer comes from the database anyway
  }
}

// Why this order: highest first, equal scores by player id, and the index gives it without a sort.
Json read_list(const std::string& game_id) {
  auto rows = run("SELECT player_id, score FROM scores WHERE game_id = $1 ORDER BY score DESC, player_id LIMIT $2",
                  game_id, LIST_SIZE);
  Json entries = Json::array();
  for (const auto& row : rows) {
    entries.push_back({{"player_id", row.get<std::string>("player_id")}, {"score", row.get<long long>("score")}});
  }
  return entries;
}

void setup(Router& app) {
  // Why: everyone keeps their game's list open.
  app.get("/games/{game_id}/top", [](std::string game_id) -> Json {
    std::string key = "top:" + game_id;
    auto hit = cached(key);
    if (hit) return {{"game_id", game_id}, {"entries", Json::parse(*hit)}};
    Json entries = read_list(game_id);
    keep(key, entries.dump());
    return {{"game_id", game_id}, {"entries", entries}};
  });

  // Why one row: a player has one score in one game.
  app.post("/games/{game_id}/scores", [](std::string game_id, Score body) -> Json {
    // Why before the write: a refused score must change nothing.
    if (body.score < 0) fail(400, "invalid_score");
    // The flaw: another copy can insert between the read and the write.
    if (!run("SELECT 1 FROM scores WHERE player_id = $1", body.player_id).empty()) {
      run("UPDATE scores SET game_id = $1, score = $2 WHERE player_id = $3", game_id, body.score, body.player_id);
    } else {
      run("INSERT INTO scores (player_id, game_id, score) VALUES ($1, $2, $3)", body.player_id, game_id, body.score);
    }
    return {{"player_id", body.player_id}, {"game_id", game_id}, {"score", body.score}};
  });
}
