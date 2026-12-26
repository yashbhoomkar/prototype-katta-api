// ride_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (wrong): Refuses a ride that reaches the limit.
#include <algorithm>
#include <chrono>

#include "katta.h"
using namespace katta;

Sql db("ride_db");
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

// What is left of a limit. Why never below 0: a limit may be lowered after the money was spent.
long long left(long long limit, long long spent) { return std::max(0LL, limit - spent); }

// Counts a ride and answers what is left. Why the company's row is locked: its rides take turns.
Json count(const std::string& company_id, const Ride& body) {
  auto tx = db.begin();
  auto limits = tx.query_one("SELECT worker_day_cents, company_month_cents FROM companies WHERE company_id = $1 "
                             "FOR UPDATE", company_id);
  if (!limits) fail(404, "not_found");
  auto day_limit = limits->get<long long>("worker_day_cents");
  auto month_limit = limits->get<long long>("company_month_cents");
  auto old = tx.query_one("SELECT worker_id, day FROM rides WHERE company_id = $1 AND ride_id = $2",
                          company_id, body.ride_id);
  // Why the first ride's worker and day: a repeat answers for those.
  auto worker_id = old ? old->get<std::string>("worker_id") : body.worker_id;
  auto day = old ? old->get<std::string>("day") : body.day;
  auto sum = tx.query_one("SELECT SUM(cents) FROM rides WHERE company_id = $1 AND worker_id = $2 AND day = $3",
                          company_id, worker_id, day);
  long long today = (*sum)[0].is_null() ? 0 : sum->get<long long>(0);
  auto found = tx.query_one("SELECT spent FROM company_months WHERE company_id = $1 AND month = $2",
                            company_id, day.substr(0, 7));
  long long month = found ? found->get<long long>("spent") : 0;
  if (!old) {
    // The flaw: >= instead of >, so a ride that exactly reaches the worker's limit is refused.
    if (today + body.cents >= day_limit) fail(409, "worker_limit");
    if (month + body.cents > month_limit) fail(409, "company_limit");
    tx.exec("INSERT INTO rides (company_id, ride_id, worker_id, day, cents) VALUES ($1, $2, $3, $4, $5)",
            company_id, body.ride_id, body.worker_id, body.day, body.cents);
    tx.exec("INSERT INTO company_months (company_id, month, spent) VALUES ($1, $2, $3) "
            "ON CONFLICT (company_id, month) DO UPDATE SET spent = company_months.spent + EXCLUDED.spent",
            company_id, day.substr(0, 7), body.cents);
    today += body.cents;
    month += body.cents;
  }
  tx.commit();
  return {{"worker_left", left(day_limit, today)}, {"company_left", left(month_limit, month)}};
}

void setup(Router& app) {
  // Why one statement: it makes the company or replaces its limits; 200 or 400.
  app.put("/companies/{company_id}/limits", [](std::string company_id, Limits body) -> Json {
    for (auto value : {body.worker_day_cents, body.company_month_cents}) {
      if (value < 0 || value > MAX_LIMIT) fail(400, "invalid_limit");
    }
    try {
      db.exec("INSERT INTO companies (company_id, worker_day_cents, company_month_cents) VALUES ($1, $2, $3) "
              "ON CONFLICT (company_id) DO UPDATE SET worker_day_cents = EXCLUDED.worker_day_cents, "
              "company_month_cents = EXCLUDED.company_month_cents",
              company_id, body.worker_day_cents, body.company_month_cents);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"saved", true}};
  });

  // Why: a ride is counted once and only under both limits; 201, 404 or 409.
  app.post("/companies/{company_id}/rides", 201, [](std::string company_id, Ride body) -> Json {
    check_date(body.day);
    try {
      return count(company_id, body);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });

  // Why: what a company has spent in a month; 200 or 404.
  app.get("/companies/{company_id}/months", [](std::string company_id, Query<Month> query) -> Json {
    // Why "-01": a month is real when its first day is.
    check_date(query->month + "-01");
    try {
      auto row = db.query_one("SELECT m.spent FROM companies c LEFT JOIN company_months m "
                              "ON m.company_id = c.company_id AND m.month = $1 WHERE c.company_id = $2",
                              query->month, company_id);
      if (!row) fail(404, "not_found");
      return {{"spent", (*row)["spent"].is_null() ? 0 : row->get<long long>("spent")}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });
}
