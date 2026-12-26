// comment_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (correct): SQL; the show's counter and the comment are written in one transaction, pages are cached.
#include <algorithm>

#include "katta.h"
using namespace katta;

Sql db("comment_db");
Redis cache("comment_cache");
// Why: the limits the problem sets.
constexpr int MAX_TEXT = 200, PAGE = 20;
// Why 16 bytes: an id that nobody hits by chance.
constexpr int ID_BYTES = 16;
// Why 1 second: all viewers who ask for the same point share one read, and a comment still shows within 3 seconds.
constexpr int FRESH_S = 1;

// Why a struct: the body is declared with its fields; the front door has already checked their types.
struct Comment {
  std::string comment_key;
  std::string person;
  std::string text;
  static auto fields() {
    return std::tuple(field("comment_key", &Comment::comment_key), field("person", &Comment::person),
                      field("text", &Comment::text));
  }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// Why before any store is asked: a refused comment costs nothing.
void check_text(const std::string& text) {
  // Why not size(): the limit counts letters, and one letter of UTF-8 can take several bytes.
  auto letters = std::count_if(text.begin(), text.end(), [](char c) { return (c & 0xC0) != 0x80; });
  if (letters < 1 || letters > MAX_TEXT) fail(400, "invalid_text");
}

// The number of the last comment the viewer has. Why checked: a made-up mark must not reach the store.
long long number_of(const std::string& after) {
  if (after == "start") return 0;
  if (after.size() < 2 || after.size() > 13 || after[0] != 'c' ||
      after.find_first_not_of("0123456789", 1) != std::string::npos) {
    fail(400, "invalid_after");
  }
  return std::stoll(after.substr(1));
}

// Why next from the last row given: what did not fit comes with the next question. A row is [n, comment_id, text].
Json answer(const std::string& after, const Json& rows) {
  Json comments = Json::array();
  for (const Json& row : rows) comments.push_back({{"comment_id", row[1]}, {"text", row[2]}});
  std::string next = rows.empty() ? after : "c" + std::to_string(rows[rows.size() - 1][0].get<long long>());
  return {{"comments", comments}, {"next", next}};
}

// The page from the cache, or nothing. Why errors pass: the store can answer without the cache.
std::optional<Json> cached(const std::string& key) {
  try {
    auto found = cache.get(key);
    if (!found) return std::nullopt;
    return Json::parse(*found);
  } catch (const RedisError&) {
    return std::nullopt;
  }
}

// Why a failed write passes: the answer is right without the copy.
void keep(const std::string& key, const Json& page) {
  try {
    cache.set(key, page.dump(), {.ex = FRESH_S});
  } catch (const RedisError&) {
  }
}

// The comment_id. Why the lock comes first: until the commit no one else gets a number, so none is skipped.
std::string append(const std::string& show_id, const Comment& body) {
  auto tx = db.begin();
  tx.exec("INSERT INTO shows (show_id, last) VALUES ($1, 0) ON CONFLICT (show_id) DO NOTHING", show_id);
  auto last = tx.query_one("SELECT last FROM shows WHERE show_id = $1 FOR UPDATE", show_id)->get<long long>("last");
  auto old = tx.query_one("SELECT comment_id FROM comments WHERE show_id = $1 AND comment_key = $2",
                          show_id, body.comment_key);
  if (old) {
    tx.commit();
    return old->get<std::string>("comment_id");
  }
  auto comment_id = random_id(ID_BYTES);
  tx.exec("INSERT INTO comments (show_id, n, comment_key, comment_id, person, body) VALUES ($1, $2, $3, $4, $5, $6)",
          show_id, last + 1, body.comment_key, comment_id, body.person, body.text);
  tx.exec("UPDATE shows SET last = $1 WHERE show_id = $2", last + 1, show_id);
  tx.commit();
  return comment_id;
}

// Why a struct: the query value of a page, with its default.
struct After {
  std::string after;
  static auto fields() { return std::tuple(field("after", &After::after).or_else("start")); }
};

void setup(Router& app) {
  // Why 503: a database that cannot be reached is not the writer's mistake.
  app.post("/shows/{show_id}/comments", 201, [](std::string show_id, Comment body) -> Json {
    check_text(body.text);
    try {
      return {{"comment_id", append(show_id, body)}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });

  // Why the cache key holds the point: viewers at the same point get the same page.
  app.get("/shows/{show_id}/comments", [](std::string show_id, Query<After> query) -> Json {
    auto number = number_of(query->after);
    auto key = "page:" + show_id + ":" + std::to_string(number);
    auto rows = cached(key);
    if (!rows) {
      rows = Json::array();
      try {
        for (const auto& row : db.query("SELECT n, comment_id, body FROM comments WHERE show_id = $1 AND n > $2 "
                                        "ORDER BY n LIMIT $3", show_id, number, PAGE)) {
          rows->push_back(Json::array({row["n"], row["comment_id"], row["body"]}));
        }
      } catch (const DbUnavailable&) {
        fail(503, "unavailable");
      }
      keep(key, *rows);
    }
    return answer(query->after, *rows);
  });
}
