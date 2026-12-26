// numbers_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (correct): SQL; a row for each store and day is locked, so one visit at a time is counted.
#include <chrono>

#include "katta.h"
using namespace katta;

Sql db("numbers_db");

// Why structs: the body and the query are declared here; the front door has already checked their types.
struct Visit {
  std::string visit_id;
  static auto fields() { return std::tuple(field("visit_id", &Visit::visit_id)); }
};

struct Day {
  std::string day;
  static auto fields() { return std::tuple(field("day", &Day::day)); }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// Why the form too: other ISO spellings are not the described one.
bool real_day(const std::string& text) {
  if (text.size() != 10 || text[4] != '-' || text[7] != '-') return false;
  for (int i : {0, 1, 2, 3, 5, 6, 8, 9})
    if (text[i] < '0' || text[i] > '9') return false;
  int year = std::stoi(text.substr(0, 4));
  std::chrono::year_month_day date{std::chrono::year{year},
                                   std::chrono::month(std::stoi(text.substr(5, 2))),
                                   std::chrono::day(std::stoi(text.substr(8, 2)))};
  return year >= 1 && date.ok();
}

// Why one transaction: the counter and the visit change together, or not at all.
int take(const std::string& store_id, const std::string& day, const std::string& visit_id) {
  // Why their own names: the counter belongs to one store and day.
  const std::string &counter_store = store_id, &counter_day = day;
  auto tx = db.begin();
  tx.exec("INSERT INTO counters (store_id, day, last) VALUES ($1, $2, 0) ON CONFLICT (store_id, day) DO NOTHING",
          counter_store, counter_day);
  auto counter = tx.query_one("SELECT last FROM counters WHERE store_id = $1 AND day = $2 FOR UPDATE",
                              counter_store, counter_day);
  int last = counter->get<int>("last");
  // Why after the lock: the same visit asked twice at once must see the first answer.
  auto old = tx.query_one("SELECT number FROM visits WHERE store_id = $1 AND day = $2 AND visit_id = $3",
                          store_id, day, visit_id);
  if (old) return old->get<int>("number");
  int number = last + 1;
  tx.exec("UPDATE counters SET last = $1 WHERE store_id = $2 AND day = $3", number, counter_store, counter_day);
  tx.exec("INSERT INTO visits (store_id, day, visit_id, number) VALUES ($1, $2, $3, $4)",
          store_id, day, visit_id, number);
  tx.commit();
  return number;
}

void setup(Router& app) {
  // Why: the visit's number, new or the one it already has.
  app.post("/stores/{store_id}/days/numbers", 201, [](std::string store_id, Query<Day> query, Visit body) -> Json {
    if (!real_day(query->day)) fail(400, "invalid_day");
    try {
      return {{"visit_id", body.visit_id}, {"number", take(store_id, query->day, body.visit_id)}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });

  // Why no check of the day: a day that does not exist has no numbers, so 404 is right.
  app.get("/stores/{store_id}/days/numbers/{number}",
          [](std::string store_id, long long number, Query<Day> query) -> Json {
    try {
      auto row = db.query_one("SELECT visit_id FROM visits WHERE store_id = $1 AND day = $2 AND number = $3",
                              store_id, query->day, number);
      if (!row) fail(404, "not_found");
      return {{"visit_id", row->get<std::string>("visit_id")}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });
}
