// news_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (wrong): Looks for the url first and writes later.
#include <algorithm>
#include <array>

#include "katta.h"
using namespace katta;

Sql db("news_db");
Redis cache("news_cache");
// Why these four: the topics of the problem; "all" is read only.
constexpr std::array<std::string_view, 4> TOPICS = {"tech", "sport", "money", "world"};
// Why 20: a page of the problem.
constexpr std::size_t PAGE = 20;
// Why 500: the longest address that is stored.
constexpr std::size_t MAX_URL = 500;
// Why 30: a new article must show within 60 seconds.
constexpr int CACHE_S = 30;

// Why structs: the body and the query are declared here; the front door has already checked their types.
struct Article {
  std::string source;
  std::string url;
  std::string title;
  std::string topic;
  long long published_at;
  static auto fields() {
    return std::tuple(field("source", &Article::source).length(1, 64), field("url", &Article::url),
                      field("title", &Article::title).length(1, 200), field("topic", &Article::topic),
                      field("published_at", &Article::published_at).min(0).max(4102444800));
  }
};

struct Page {
  std::string after;
  static auto fields() { return std::tuple(field("after", &Page::after)); }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// Why: one of the four topics.
bool is_topic(const std::string& topic) { return std::find(TOPICS.begin(), TOPICS.end(), topic) != TOPICS.end(); }

// Why: the number of letters; a letter outside English is several bytes of which only the first counts.
std::size_t letters(const std::string& text) {
  return std::count_if(text.begin(), text.end(), [](char c) { return (c & 0xC0) != 0x80; });
}

// Why before any write: a refused article leaves nothing behind.
void check(const Article& body) {
  if (letters(body.url) > MAX_URL || !(body.url.starts_with("http://") || body.url.starts_with("https://")))
    fail(400, "invalid_url");
  if (!is_topic(body.topic)) fail(400, "invalid_topic");
}

// Where a page goes on.
struct Place {
  long long published_at;
  std::string url;
};

// The place a page goes on after, or nothing for the first page or a value this service never made.
std::optional<Place> place(const std::string& after) {
  std::size_t line = after.find('_');
  if (line == std::string::npos || line < 1 || line > 12 || line + 1 == after.size() ||
      after.find_first_not_of("0123456789") != line)
    return std::nullopt;
  return Place{std::stoll(after.substr(0, line)), after.substr(line + 1)};
}

// Why taken from 10 to the 12th: a newer time gives a smaller text of the same width.
std::string sort_key(long long published_at, const std::string& url) {
  std::string number = std::to_string(1000000000000LL - published_at);
  return std::string(13 - std::min<std::size_t>(13, number.size()), '0') + number + "#" + url;
}

// The answer from up to 21 rows. Why one more is read: it says whether an older one exists.
Json page_of(const std::vector<Row>& rows) {
  Json articles = Json::array();
  for (std::size_t i = 0; i < rows.size() && i < PAGE; ++i)
    articles.push_back({{"article_id", "a-" + std::to_string(rows[i].get<long long>("article_id"))},
                        {"title", rows[i]["title"]}});
  // Why both in "next": two articles can share a time, and the url then says which comes first.
  std::string next = "end";
  if (rows.size() > PAGE) {
    const Row& last = rows[PAGE - 1];
    next = std::to_string(last.get<long long>("published_at")) + "_" + last.get<std::string>("url");
  }
  return {{"articles", articles}, {"next", next}};
}

// The name of a kept page.
std::string page_key(const std::string& topic, const std::string& after) { return "page:" + topic + ":" + after; }

// The kept page, if there is one.
std::optional<Json> cached(const std::string& topic, const std::string& after) {
  try {
    auto kept = cache.get(page_key(topic, after));
    if (kept) return Json::parse(*kept);
  } catch (const RedisError&) {
    // Why nothing to do: without the cache the store still answers.
  }
  return std::nullopt;
}

// Why with a time limit: a kept page lacks the newest articles for no longer than this.
void keep(const std::string& topic, const std::string& after, const Json& answer) {
  try {
    cache.set(page_key(topic, after), answer.dump(), {.ex = CACHE_S});
  } catch (const RedisError&) {
    // Why nothing to do: the answer is already there.
  }
}

// Why keyset, not offset: newer articles that arrive in between must not move the page.
Json read(const std::string& topic, const std::string& after) {
  auto last = place(after);
  // Why one column for the order: newest first and then by url is then one ascending walk of one index.
  std::string since = last ? sort_key(last->published_at, last->url) : "";
  if (topic == "all")
    return page_of(db.query("SELECT article_id, title, published_at, url FROM articles WHERE sort_key > $1 "
                            "ORDER BY sort_key LIMIT $2", since, PAGE + 1));
  return page_of(db.query("SELECT article_id, title, published_at, url FROM articles "
                          "WHERE topic = $1 AND sort_key > $2 ORDER BY sort_key LIMIT $3", topic, since, PAGE + 1));
}

void setup(Router& app) {
  // Why: one article for one url; 201 or 400.
  app.post("/articles", 201, [](Article body) -> Json {
    check(body);
    std::optional<Row> row;
    bool fresh = false;
    try {
      // The flaw: the look and the write are two steps, so two sends of one url at once both write an article.
      row = db.query_one("SELECT article_id FROM articles WHERE url = $1 ORDER BY article_id LIMIT 1", body.url);
      fresh = !row.has_value();
      if (fresh)
        row = db.query_one("INSERT INTO articles (url, source, title, topic, published_at, sort_key) "
                           "VALUES ($1, $2, $3, $4, $5, $6) RETURNING article_id",
                           body.url, body.source, body.title, body.topic, body.published_at,
                           sort_key(body.published_at, body.url));
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"article_id", "a-" + std::to_string(row->get<long long>("article_id"))}, {"new", fresh}};
  });

  // Why from the cache first: everybody reads the same first pages.
  app.get("/news/{topic}", [](std::string topic, Query<Page> page) -> Json {
    if (topic != "all" && !is_topic(topic)) fail(400, "invalid_topic");
    auto answer = cached(topic, page->after);
    if (!answer) {
      try {
        answer = read(topic, page->after);
      } catch (const DbUnavailable&) {
        fail(503, "unavailable");
      }
      keep(topic, page->after, *answer);
    }
    return *answer;
  });
}
