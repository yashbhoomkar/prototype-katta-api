// ride_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (correct): SQL; counters for the worker's day and the company's month, added to only under the limit, in one
// transaction. Why only HTTP here: routes, bodies and status codes; the queries and the rule are in rides.h.
#include <chrono>

#include "katta.h"
#include "rides.h"
using namespace katta;

// Why made here: one client for each copy of the server, handed to the only struct that uses it.
RideStore store{Sql("ride_db")};
RideService rides{store};
// Why: the limit of the problem.
constexpr long long MAX_LIMIT = 1'000'000'000'000;

// Why structs: the bodies are declared with their limits; the front door has already checked them.
struct Limits {
  long long worker_day_cents;
  long long company_month_cents;
  static auto fields() {
    return std::tuple(field("worker_day_cents", &Limits::worker_day_cents),
                      field("company_month_cents", &Limits::company_month_cents));
  }
};

struct Ride {
  std::string ride_id;
  std::string worker_id;
  std::string day;
  long long cents;
  static auto fields() {
    return std::tuple(field("ride_id", &Ride::ride_id).length(1, 64),
                      field("worker_id", &Ride::worker_id).length(1, 64), field("day", &Ride::day),
                      // Why at least 1: a ride of nothing or less would give money back.
                      field("cents", &Ride::cents).min(1).max(1000000));
  }
};

struct Month {
  std::string month;
  static auto fields() { return std::tuple(field("month", &Month::month)); }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const std::string& code) { throw HttpError(status, {{"error", code}}); }

// Why the form and the calendar: a day "2026-01-31" must be written so and must be real.
void check_date(const std::string& text) {
  if (text.size() == 10 && text[4] == '-' && text[7] == '-') {
    bool digits = true;
    for (std::size_t i : {0, 1, 2, 3, 5, 6, 8, 9}) digits = digits && text[i] >= '0' && text[i] <= '9';
    if (digits) {
      int year = std::stoi(text.substr(0, 4));
      std::chrono::year_month_day date{std::chrono::year(year), std::chrono::month(std::stoi(text.substr(5, 2))),
                                       std::chrono::day(std::stoi(text.substr(8, 2)))};
      if (year >= 1 && date.ok()) return;
    }
  }
  fail(422, "invalid_date");
}

void setup(Router& app) {
  // Why one statement: it makes the company or replaces its limits; 200 or 400.
  app.put("/companies/{company_id}/limits", [](std::string company_id, Limits body) -> Json {
    for (auto value : {body.worker_day_cents, body.company_month_cents}) {
      if (value < 0 || value > MAX_LIMIT) fail(400, "invalid_limit");
    }
    try {
      store.set_limits(company_id, body.worker_day_cents, body.company_month_cents);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"saved", true}};
  });

  // Why: a ride is counted once and only under both limits; 201, 404 or 409.
  app.post("/companies/{company_id}/rides", 201, [](std::string company_id, Ride body) -> Json {
    check_date(body.day);
    try {
      auto [worker_left, company_left] = rides.count(company_id, body.ride_id, body.worker_id, body.day, body.cents);
      return {{"worker_left", worker_left}, {"company_left", company_left}};
    } catch (const NoCompany&) {
      fail(404, "not_found");
    } catch (const OverLimit& refused) {
      fail(409, refused.code);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });

  // Why: what a company has spent in a month; 200 or 404.
  app.get("/companies/{company_id}/months", [](std::string company_id, Query<Month> query) -> Json {
    // Why "-01": a month is real when its first day is.
    check_date(query->month + "-01");
    try {
      auto row = store.month_of(company_id, query->month);
      if (!row) fail(404, "not_found");
      return {{"spent", (*row)["spent"].is_null() ? 0 : row->get<long long>("spent")}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });
}
