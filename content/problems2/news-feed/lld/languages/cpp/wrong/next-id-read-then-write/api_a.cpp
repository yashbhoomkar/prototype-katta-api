// api_a.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (wrong): the next id is the last number plus one, read and then written.
#include "katta.h"
using namespace katta;

Sql db("posts_db");
Redis cache("feed_cache");
// Why 30 seconds: the oldest a feed may be, so a copy that was missed by the delete is still in time.
constexpr int FEED_SECONDS = 30;
// Why 20: a feed holds only the newest 20 posts.
constexpr int FEED_SIZE = 20;

// Why a struct: the body is declared, and the front door has already checked its types.
struct Post {
  std::string text;
  static auto fields() { return std::tuple(field("text", &Post::text)); }
};

// The error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// Why its own function: a database that cannot be reached gives 503, never a wrong answer.
template <class... Values> std::vector<Row> run(Text statement, const Values&... values) {
  try {
    return db.query(statement, values...);
  } catch (const DbUnavailable&) {
    fail(503, "unavailable");
  }
}

// Why its own function: a cache that cannot be reached counts as a miss.
std::optional<Json> cached_feed(const std::string& user_id) {
  try {
    auto kept = cache.get("feed:" + user_id);
    if (!kept) return std::nullopt;
    return Json::parse(*kept);
  } catch (const RedisUnavailable&) {
    return std::nullopt;
  }
}

// Why: the cache only saves the next read, so a failure to fill it is not the reader's problem.
void keep_feed(const std::string& user_id, const Json& posts) {
  try {
    cache.set("feed:" + user_id, posts.dump(), {.ex = FEED_SECONDS});
  } catch (const RedisUnavailable&) {
    // Why nothing: the answer comes from the database anyway
  }
}

// Why: the next open then sees the new post at once instead of after 30 seconds.
void drop_feed(const std::string& user_id) {
  try {
    cache.del("feed:" + user_id);
  } catch (const RedisUnavailable&) {
    // Why nothing: the kept copy ends by itself within 30 seconds
  }
}

// Why by the row number and not the clock: the database counts the posts in the order it took them.
Json newest(const std::string& user_id) {
  auto rows = run("SELECT post_id, text FROM posts WHERE user_id = $1 ORDER BY n DESC LIMIT $2", user_id, FEED_SIZE);
  Json posts = Json::array();
  for (const auto& row : rows) {
    posts.push_back({{"id", row.get<std::string>("post_id")}, {"text", row.get<std::string>("text")}});
  }
  return posts;
}

void setup(Router& app) {
  // Why: opening the app reads one feed.
  app.get("/feeds/{user_id}", [](std::string user_id) -> Json {
    auto posts = cached_feed(user_id);
    if (!posts) {
      posts = newest(user_id);
      keep_feed(user_id, *posts);
    }
    return {{"user_id", user_id}, {"posts", *posts}};
  });

  // Why the database first: a post is accepted only when it is kept.
  app.post("/feeds/{user_id}/posts", [](std::string user_id, Post body) -> Json {
    // The flaw: two posts at once read the same last number and get the same id.
    auto last = run("SELECT n FROM posts ORDER BY n DESC LIMIT $1", 1);
    std::string post_id = "p" + std::to_string(last.empty() ? 1 : last[0].get<long long>("n") + 1);
    try {
      db.exec("INSERT INTO posts (post_id, user_id, text) VALUES ($1, $2, $3)", post_id, user_id, body.text);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    drop_feed(user_id);
    return {{"id", post_id}};
  });
}
