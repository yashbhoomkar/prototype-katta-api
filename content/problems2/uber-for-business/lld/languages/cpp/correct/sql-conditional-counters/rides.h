// rides.h -- how companies, rides and counters are stored, and the rule for counting a ride. No HTTP here.
// Sample (correct): SQL; counters for the worker's day and the company's month, added to only under the limit.
#pragma once

#include <algorithm>

#include "katta.h"
using namespace katta;

// Why their own exceptions: the rule says what is wrong without knowing about status codes. Thrown inside the
// transaction, they also undo it.
struct NoCompany {};

// Which limit refused the ride: "worker_limit" or "company_limit".
struct OverLimit {
  std::string code;
};

// What is left of a limit. Why never below 0: a limit may be lowered after the money was spent.
inline long long left(long long limit, long long spent) { return std::max(0LL, limit - spent); }

// Why a struct: it alone talks to the database, so every query is in one place. A method of the rule takes the open
// transaction to run in.
struct RideStore {
  Sql db;

  // Why offered here: the rule says which steps belong together without touching the database itself.
  Transaction transaction() { return db.begin(); }

  // Why one statement: it makes the company or replaces its limits.
  void set_limits(const std::string& company_id, long long worker_day_cents, long long company_month_cents) {
    db.exec("INSERT INTO companies (company_id, worker_day_cents, company_month_cents) VALUES ($1, $2, $3) "
            "ON CONFLICT (company_id) DO UPDATE SET worker_day_cents = EXCLUDED.worker_day_cents, "
            "company_month_cents = EXCLUDED.company_month_cents",
            company_id, worker_day_cents, company_month_cents);
  }

  // The row with the two limits, or nothing.
  std::optional<Row> limits_of(Transaction& tx, const std::string& company_id) {
    return tx.query_one("SELECT worker_day_cents, company_month_cents FROM companies WHERE company_id = $1",
                        company_id);
  }

  // The row with spent, or nothing for no company. Why one join: the company and the sum of the month in one read.
  std::optional<Row> month_of(const std::string& company_id, const std::string& month) {
    return db.query_one("SELECT m.spent FROM companies c LEFT JOIN company_months m ON m.company_id = c.company_id "
                        "AND m.month = $1 WHERE c.company_id = $2", month, company_id);
  }

  // True if the ride is new. Why the key decides: the same ride_id is counted once.
  bool add_ride(Transaction& tx, const std::string& company_id, const std::string& ride_id,
                const std::string& worker_id, const std::string& day, long long cents) {
    return tx.exec("INSERT INTO rides (company_id, ride_id, worker_id, day, cents) VALUES ($1, $2, $3, $4, $5) "
                   "ON CONFLICT (company_id, ride_id) DO NOTHING", company_id, ride_id, worker_id, day, cents) > 0;
  }

  // The worker_id and day of a ride that is already there.
  Row ride(Transaction& tx, const std::string& company_id, const std::string& ride_id) {
    return tx.query_one("SELECT worker_id, day FROM rides WHERE company_id = $1 AND ride_id = $2",
                        company_id, ride_id).value();
  }

  // (the worker's day, the company's month). Why one statement: both are read as of the same moment.
  std::pair<long long, long long> sums(Transaction& tx, const std::string& company_id, const std::string& worker_id,
                                       const std::string& day) {
    auto row = tx.query_one("SELECT w.spent, m.spent FROM worker_days w JOIN company_months m "
                            "ON m.company_id = w.company_id AND m.month = $1 "
                            "WHERE w.company_id = $2 AND w.worker_id = $3 AND w.day = $4",
                            day.substr(0, 7), company_id, worker_id, day).value();
    return {row.get<long long>(0), row.get<long long>(1)};
  }

  // The worker's new sum, or nothing if it would pass the limit.
  std::optional<long long> add_to_day(Transaction& tx, const std::string& company_id, const std::string& worker_id,
                                      const std::string& day, long long cents, long long limit) {
    tx.exec("INSERT INTO worker_days (company_id, worker_id, day, spent) VALUES ($1, $2, $3, 0) "
            "ON CONFLICT (company_id, worker_id, day) DO NOTHING", company_id, worker_id, day);
    // Why the limit in the WHERE: the check and the change are one statement, so no other ride comes between.
    auto row = tx.query_one("UPDATE worker_days SET spent = spent + $1 WHERE company_id = $2 AND worker_id = $3 "
                            "AND day = $4 AND spent + $5 <= $6 RETURNING spent",
                            cents, company_id, worker_id, day, cents, limit);
    if (!row) return std::nullopt;
    return row->get<long long>("spent");
  }

  // The company's new sum, or nothing if it would pass the limit.
  std::optional<long long> add_to_month(Transaction& tx, const std::string& company_id, const std::string& month,
                                        long long cents, long long limit) {
    tx.exec("INSERT INTO company_months (company_id, month, spent) VALUES ($1, $2, 0) "
            "ON CONFLICT (company_id, month) DO NOTHING", company_id, month);
    auto row = tx.query_one("UPDATE company_months SET spent = spent + $1 WHERE company_id = $2 AND month = $3 "
                            "AND spent + $4 <= $5 RETURNING spent", cents, company_id, month, cents, limit);
    if (!row) return std::nullopt;
    return row->get<long long>("spent");
  }
};

// Why a struct: counting a ride is a rule that joins several steps of the store.
struct RideService {
  // Why passed in: the rule uses the store and never the database itself.
  RideStore& store;

  // (what is left for the worker, for the company). Why one transaction: the ride and both counters change together,
  // or not at all.
  std::pair<long long, long long> count(const std::string& company_id, const std::string& ride_id,
                                        const std::string& worker_id, const std::string& day, long long cents) {
    auto tx = store.transaction();
    auto limits = store.limits_of(tx, company_id);
    if (!limits) throw NoCompany();
    auto day_limit = limits->get<long long>("worker_day_cents");
    auto month_limit = limits->get<long long>("company_month_cents");
    long long today = 0, month = 0;
    // Why first: a second request with the same ride_id stops here.
    if (!store.add_ride(tx, company_id, ride_id, worker_id, day, cents)) {
      auto first = store.ride(tx, company_id, ride_id);
      std::tie(today, month) = store.sums(tx, company_id, first.get<std::string>("worker_id"),
                                          first.get<std::string>("day"));
    } else {
      auto new_day = store.add_to_day(tx, company_id, worker_id, day, cents, day_limit);
      // Why an exception inside the transaction: it takes the ride back too.
      if (!new_day) throw OverLimit{"worker_limit"};
      // Why last: every ride of the company meets at this row, so it is locked as shortly as possible.
      auto new_month = store.add_to_month(tx, company_id, day.substr(0, 7), cents, month_limit);
      if (!new_month) throw OverLimit{"company_limit"};
      today = *new_day;
      month = *new_month;
    }
    tx.commit();
    return {left(day_limit, today), left(month_limit, month)};
  }
};
