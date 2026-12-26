// follow_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (wrong): Reads the count, adds one and writes it back.
#include "katta.h"
using namespace katta;

Sql db("follow_db");
// Why: the limit of the problem.
constexpr int MAX_FOLLOWS = 5000;
// Why 100: the page size of the problem.
constexpr std::size_t PAGE = 100;

// Why a struct: the query is declared here.
struct Page {
  std::string after;
  static auto fields() { return std::tuple(field("after", &Page::after).or_else("start")); }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// Why an insert first: a lock needs a row, and a new person has none. Gives how many the person follows.
int lock(const Transaction& tx, const std::string& person_id) {
  tx.exec("INSERT INTO people (person_id, following) VALUES ($1, 0) ON CONFLICT (person_id) DO NOTHING", person_id);
  return tx.query_one("SELECT following FROM people WHERE person_id = $1 FOR UPDATE", person_id)->get<int>("following");
}

// False if the person is at the limit. Why one transaction: the follow and both numbers change together.
bool add(const std::string& person_id, const std::string& creator_id) {
  auto tx = db.begin();
  int following = lock(tx, person_id);
  bool there = tx.query_one("SELECT 1 FROM follows WHERE person_id = $1 AND creator_id = $2",
                            person_id, creator_id).has_value();
  if (there || following >= MAX_FOLLOWS) {
    tx.commit();
    return there;
  }
  tx.exec("UPDATE people SET following = following + 1 WHERE person_id = $1", person_id);
  // Why one statement that adds: two people who follow at once must both be counted.
  // The flaw: the count is read without a lock and written back, so follows at once can count as one.
  auto old = tx.query_one("SELECT followers, seq FROM creators WHERE creator_id = $1", creator_id);
  long long count = old ? old->get<long long>("followers") : 0, seq = old ? old->get<long long>("seq") : 0;
  tx.exec("INSERT INTO creators (creator_id, followers, seq) VALUES ($1, $2, $3) ON CONFLICT (creator_id) "
          "DO UPDATE SET followers = EXCLUDED.followers, seq = EXCLUDED.seq", creator_id, count + 1, seq + 1);
  // Why read after the write: the row stays locked until the commit, so this number is ours alone.
  auto row = tx.query_one("SELECT seq FROM creators WHERE creator_id = $1", creator_id);
  tx.exec("INSERT INTO follows (person_id, creator_id, at) VALUES ($1, $2, $3)",
          person_id, creator_id, row->get<long long>("seq"));
  tx.commit();
  return true;
}

// Why the numbers go down only if a row was there: stopping twice must count once.
void remove_follow(const std::string& person_id, const std::string& creator_id) {
  auto tx = db.begin();
  lock(tx, person_id);
  if (tx.exec("DELETE FROM follows WHERE person_id = $1 AND creator_id = $2", person_id, creator_id)) {
    tx.exec("UPDATE people SET following = following - 1 WHERE person_id = $1", person_id);
    tx.exec("UPDATE creators SET followers = followers - 1 WHERE creator_id = $1", creator_id);
  }
  tx.commit();
}

void setup(Router& app) {
  // Why the self check first: it needs no database.
  app.put("/people/{person_id}/follows/{creator_id}", [](std::string person_id, std::string creator_id) -> Json {
    if (person_id == creator_id) fail(400, "self_follow");
    bool added = false;
    try {
      added = add(person_id, creator_id);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    if (!added) fail(409, "too_many");
    return {{"following", true}};
  });

  // Why no error for a missing follow: the answer is the same.
  app.del("/people/{person_id}/follows/{creator_id}", [](std::string person_id, std::string creator_id) -> Json {
    try {
      remove_follow(person_id, creator_id);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"following", false}};
  });

  // Why one lookup: the key is the pair.
  app.get("/people/{person_id}/follows/{creator_id}", [](std::string person_id, std::string creator_id) -> Json {
    try {
      auto row = db.query_one("SELECT 1 FROM follows WHERE person_id = $1 AND creator_id = $2", person_id, creator_id);
      return {{"following", row.has_value()}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });

  // Why one more row than a page: it tells whether there is an older follower.
  app.get("/creators/{creator_id}/followers", [](std::string creator_id, Query<Page> page) -> Json {
    std::size_t dot = page->after.find('.');
    std::string at = page->after.substr(0, dot);
    std::string query = "SELECT person_id, at FROM follows WHERE creator_id = $1 ";
    std::vector<Json> values = {creator_id};
    // Why time and person: two follows can share a time.
    if (dot != std::string::npos && !at.empty() && at.size() <= 18 &&
        at.find_first_not_of("0123456789") == std::string::npos) {
      query += "AND (at < $2 OR (at = $3 AND person_id < $4)) ";
      values.insert(values.end(), {std::stoll(at), std::stoll(at), page->after.substr(dot + 1)});
    }
    values.push_back(PAGE + 1);
    query += "ORDER BY at DESC, person_id DESC LIMIT $" + std::to_string(values.size());
    std::vector<Row> rows;
    long long count = 0;
    try {
      rows = db.query(query, values);
      auto number = db.query_one("SELECT followers FROM creators WHERE creator_id = $1", creator_id);
      if (number) count = number->get<long long>("followers");
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    Json person_ids = Json::array();
    for (std::size_t i = 0; i < rows.size() && i < PAGE; ++i) person_ids.push_back(rows[i]["person_id"]);
    std::string next = "end";
    if (rows.size() > PAGE) {
      const Row& last = rows[PAGE - 1];
      next = std::to_string(last.get<long long>("at")) + "." + last.get<std::string>("person_id");
    }
    return {{"person_ids", person_ids}, {"count", count}, {"next", next}};
  });
}
