// review_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (wrong): Reads the home's row without a lock.
#include "katta.h"
using namespace katta;

Sql db("review_db");
// Why 20: the page size of the problem.
constexpr int PAGE = 20;

// Why structs: the body and the query are declared here; the front door has already checked their types.
struct Review {
  int stars;
  std::string text;
  static auto fields() { return std::tuple(field("stars", &Review::stars), field("text", &Review::text)); }
};

struct Page {
  std::string after;
  static auto fields() { return std::tuple(field("after", &Page::after).or_else("start")); }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// Why one transaction: the review, the sum and the count change together or not at all.
void save(const std::string& home_id, const std::string& guest_id, int stars, const std::string& words) {
  auto tx = db.begin();
  // Why an insert first: a lock needs a row, and a new home has none.
  tx.exec("INSERT INTO homes (home_id, total, n, seq) VALUES ($1, 0, 0, 0) ON CONFLICT (home_id) DO NOTHING", home_id);
  // The flaw: no lock, so two changes of one home can read the same number and the same old review.
  auto home = tx.query_one("SELECT seq FROM homes WHERE home_id = $1", home_id);
  long long at = home->get<long long>("seq") + 1;
  auto old = tx.query_one("SELECT stars FROM reviews WHERE home_id = $1 AND guest_id = $2", home_id, guest_id);
  tx.exec("INSERT INTO reviews (home_id, guest_id, stars, words, at) VALUES ($1, $2, $3, $4, $5) "
          "ON CONFLICT (home_id, guest_id) "
          "DO UPDATE SET stars = EXCLUDED.stars, words = EXCLUDED.words, at = EXCLUDED.at",
          home_id, guest_id, stars, words, at);
  // Why the difference: a replaced review counts once, with its new stars.
  tx.exec("UPDATE homes SET total = total + $1, n = n + $2, seq = $3 WHERE home_id = $4",
          stars - (old ? old->get<int>("stars") : 0), old ? 0 : 1, at, home_id);
  tx.commit();
}

void setup(Router& app) {
  // Why the check first: refused stars must not touch the old review.
  app.put("/homes/{home_id}/reviews/{guest_id}", [](std::string home_id, std::string guest_id, Review body) -> Json {
    if (body.stars < 1 || body.stars > 5) fail(400, "invalid_stars");
    try {
      save(home_id, guest_id, body.stars, body.text);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"stars", body.stars}};
  });

  // Why one row: the sum and the count are already there.
  app.get("/homes/{home_id}/rating", [](std::string home_id) -> Json {
    long long total = 0, n = 0;
    try {
      auto row = db.query_one("SELECT total, n FROM homes WHERE home_id = $1", home_id);
      if (row) {
        total = row->get<long long>("total");
        n = row->get<long long>("n");
      }
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    // Why whole numbers: rounding down must not depend on how a fraction is stored.
    return {{"average_tenths", n ? total * 10 / n : 0}, {"count", n}};
  });

  // Why one more row than a page: it tells whether there is an older review.
  app.get("/homes/{home_id}/reviews", [](std::string home_id, Query<Page> page) -> Json {
    const std::string& after = page->after;
    std::string query = "SELECT guest_id, stars, words, at FROM reviews WHERE home_id = $1 ";
    std::vector<Json> values = {home_id};
    // Why the length: a longer number is past every review, so it limits nothing.
    if (!after.empty() && after.size() <= 18 && after.find_first_not_of("0123456789") == std::string::npos) {
      query += "AND at < $2 ";
      values.push_back(std::stoll(after));
    }
    values.push_back(PAGE + 1);
    query += "ORDER BY at DESC LIMIT $" + std::to_string(values.size());
    std::vector<Row> rows;
    try {
      rows = db.query(query, values);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    Json reviews = Json::array();
    for (std::size_t i = 0; i < rows.size() && i < PAGE; ++i) {
      const Row& row = rows[i];
      reviews.push_back({{"guest_id", row["guest_id"]}, {"stars", row["stars"]}, {"text", row["words"]}});
    }
    std::string next = rows.size() > PAGE ? std::to_string(rows[PAGE - 1].get<long long>("at")) : "end";
    return {{"reviews", reviews}, {"next", next}};
  });
}
