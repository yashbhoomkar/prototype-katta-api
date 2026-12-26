// story_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (correct): SQL; a row for each story and each view; the list is one join.
#include <algorithm>

#include "katta.h"
using namespace katta;

Sql db("story_db");
// Why 18: the longest number that fits a BIGINT; a longer id was never made and must not reach the query.
constexpr std::size_t MAX_DIGITS = 18;
// Why 24 hours in milliseconds: how long a story is shown.
constexpr long long LIFE_MS = 24 * 60 * 60 * 1000;
// Why 500: the longest address that is stored.
constexpr std::size_t MAX_URL = 500;
// Why 100: the most stories one list holds.
constexpr int PAGE = 100;

// Why structs: the bodies are declared with their fields; the front door has already checked them.
struct Story {
  std::string photo_url;
  static auto fields() { return std::tuple(field("photo_url", &Story::photo_url)); }
};

struct View {
  std::string person_id;
  static auto fields() { return std::tuple(field("person_id", &View::person_id).length(1, 64)); }
};

// One story of a list and whether the viewer has seen it.
struct Listed {
  long long number;
  bool seen;
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// Unseen first, then seen; each part keeps the order it came in, oldest first.
Json ordered(std::vector<Listed> stories) {
  std::ranges::stable_partition(stories, [](const Listed& story) { return !story.seen; });
  Json out = Json::array();
  for (const auto& story : stories) {
    out.push_back({{"story_id", "s-" + std::to_string(story.number)}, {"seen", story.seen}});
  }
  return {{"stories", out}};
}

// The story's number, or nothing if the id is not one this service made.
std::optional<long long> number_of(const std::string& story_id) {
  if (!story_id.starts_with("s-")) return std::nullopt;
  auto digits = story_id.substr(2);
  if (digits.empty() || digits.size() > MAX_DIGITS || digits.find_first_not_of("0123456789") != std::string::npos) {
    return std::nullopt;
  }
  return std::stoll(digits);
}

void setup(Router& app) {
  // Why: a new story that lives for 24 hours; 201 or 400.
  app.post("/people/{writer_id}/stories", 201, [](std::string writer_id, Story body) -> Json {
    const auto& url = body.photo_url;
    if (url.size() > MAX_URL || !(url.starts_with("http://") || url.starts_with("https://"))) fail(400, "invalid_url");
    try {
      auto row = db.query_one("INSERT INTO stories (writer_id, photo_url, created_ms) VALUES ($1, $2, $3) "
                              "RETURNING story_no", writer_id, url, now_ms());
      return {{"story_id", "s-" + std::to_string(row->get<long long>("story_no"))}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });

  // Why: a view is noted once, and only while the story lives; 200, 404 or 410.
  app.post("/stories/{story_id}/views", [](std::string story_id, View body) -> Json {
    auto number = number_of(story_id);
    try {
      std::optional<Row> row;
      if (number) row = db.query_one("SELECT created_ms FROM stories WHERE story_no = $1", *number);
      if (!row) fail(404, "not_found");
      if (now_ms() - row->get<long long>("created_ms") >= LIFE_MS) fail(410, "ended");
      db.exec("INSERT INTO views (story_no, person_id) VALUES ($1, $2) ON CONFLICT (story_no, person_id) DO NOTHING",
              *number, body.person_id);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"seen", true}};
  });

  // Why one join: the live stories and this viewer's marks in one read.
  app.get("/people/{writer_id}/stories/for/{viewer}", [](std::string writer_id, std::string viewer) -> Json {
    std::vector<Listed> stories;
    try {
      // Why newest first with a limit: the list holds the 100 newest.
      for (const auto& row : db.query(
               "SELECT s.story_no, v.person_id FROM stories s LEFT JOIN views v ON v.story_no = s.story_no "
               "AND v.person_id = $1 WHERE s.writer_id = $2 AND s.created_ms > $3 "
               "ORDER BY s.created_ms DESC, s.story_no DESC LIMIT $4", viewer, writer_id, now_ms() - LIFE_MS, PAGE)) {
        stories.push_back({row.get<long long>("story_no"), !row["person_id"].is_null()});
      }
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    std::ranges::sort(stories, {}, &Listed::number);
    return ordered(stories);
  });
}
