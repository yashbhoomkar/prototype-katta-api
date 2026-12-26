// points.h -- purchases and their points, how they are stored and the rules of earning and spending. No HTTP here.
// Sample (wrong): Reads the balance first and writes later.
#pragma once

#include <algorithm>
#include <chrono>

#include "katta.h"
using namespace katta;

// Why 365: points can be spent on the 365 days after the day they were earned.
constexpr std::chrono::days LIFE{365};

// The date of a text "2026-01-31", or nothing. Why the form is checked too: other spellings are not the described one.
inline std::optional<std::chrono::sys_days> as_date(const std::string& text) {
  if (text.size() != 10 || text[4] != '-' || text[7] != '-') return std::nullopt;
  for (std::size_t i : {0, 1, 2, 3, 5, 6, 8, 9}) {
    if (text[i] < '0' || text[i] > '9') return std::nullopt;
  }
  int year = std::stoi(text.substr(0, 4));
  std::chrono::year_month_day date{std::chrono::year(year), std::chrono::month(std::stoi(text.substr(5, 2))),
                                   std::chrono::day(std::stoi(text.substr(8, 2)))};
  if (year < 1 || !date.ok()) return std::nullopt;
  return std::chrono::sys_days(date);
}

// A day as the text "2026-01-31".
inline std::string iso(std::chrono::sys_days day) {
  std::chrono::year_month_day date{day};
  auto digits = [](int number, std::size_t width) {
    auto text = std::to_string(number);
    return std::string(width - text.size(), '0') + text;
  };
  return digits(static_cast<int>(date.year()), 4) + "-" + digits(static_cast<unsigned>(date.month()), 2) + "-" +
         digits(static_cast<unsigned>(date.day()), 2);
}

// What is left of one purchase. Why this order of the members: sorted, the earliest earned comes first.
struct Lot {
  std::string earned_on;
  std::string purchase_id;
  long long left;
  auto operator<=>(const Lot&) const = default;
};

// Why a struct: what is left of each purchase, and the rules of when points end.
struct Lots {
  // Why all rows: every rule below starts from them.
  std::vector<Lot> rows;

  // The purchases that can be spent on this day. Why text compare: these dates sort as text.
  std::vector<Lot> alive(const std::string& on) const {
    auto since = iso(*as_date(on) - LIFE);
    std::vector<Lot> out;
    for (const auto& lot : rows) {
      if (since <= lot.earned_on && lot.earned_on <= on && lot.left > 0) out.push_back(lot);
    }
    return out;
  }

  // The balance of one day.
  long long total(const std::string& on) const {
    long long sum = 0;
    for (const auto& lot : alive(on)) sum += lot.left;
    return sum;
  }

  // The day this purchase was earned.
  std::string day_of(const std::string& purchase_id) const {
    return std::ranges::find(rows, purchase_id, &Lot::purchase_id)->earned_on;
  }

  // What is left of each purchase that is used by spending, or nothing if there is not enough. Why sorted: earliest
  // earned ends first.
  std::optional<std::vector<Lot>> plan(const std::string& on, long long points) const {
    auto usable = alive(on);
    std::ranges::sort(usable);
    std::vector<Lot> after;
    for (auto& lot : usable) {
      if (!points) break;
      auto used = std::min(lot.left, points);
      lot.left -= used;
      points -= used;
      after.push_back(lot);
    }
    if (points) return std::nullopt;
    return after;
  }

  // (balance, how much of it ends first) on this day.
  std::pair<long long, long long> ending_next(const std::string& on) const {
    auto usable = alive(on);
    long long balance = 0, first = 0;
    if (!usable.empty()) {
      auto earliest = std::ranges::min(usable).earned_on;
      for (const auto& lot : usable) {
        balance += lot.left;
        if (lot.earned_on == earliest) first += lot.left;
      }
    }
    return {balance, first};
  }
};

// Why a struct: it alone talks to the database, so every query is in one place. A method takes the connection or the
// open transaction to run in.
struct PointStore {
  Sql db;

  // Why: the service says which steps happen together or not at all.
  Transaction transaction() { return db.begin(); }

  // Every purchase of the customer. Why one statement: all are read as of the same moment.
  Lots lots_of(const SqlRunner& run, const std::string& customer_id) {
    Lots lots;
    for (const auto& row :
         run.query("SELECT earned_on, purchase_id, left_points FROM lots WHERE customer_id = $1", customer_id)) {
      lots.rows.push_back({row.get<std::string>("earned_on"), row.get<std::string>("purchase_id"),
                           row.get<long long>("left_points")});
    }
    return lots;
  }

  // Why: the writes of one customer take turns, so an answer's balance is the one right after its own change.
  void lock(Transaction& tx, const std::string& customer_id) {
    tx.exec("INSERT INTO customers (customer_id) VALUES ($1) ON CONFLICT (customer_id) DO NOTHING", customer_id);
    // The flaw: the row is not locked, so two spendings at once can both read the same points and take them.
    tx.query("SELECT customer_id FROM customers WHERE customer_id = $1", customer_id);
  }

  // Why DO NOTHING: a second copy of a purchase inserts nothing.
  void add_lot(Transaction& tx, const std::string& customer_id, const std::string& purchase_id,
               const std::string& earned_on, long long points) {
    tx.exec("INSERT INTO lots (customer_id, purchase_id, earned_on, left_points) VALUES ($1, $2, $3, $4) "
            "ON CONFLICT (customer_id, purchase_id) DO NOTHING",
            customer_id, purchase_id, earned_on, points);
  }

  // The day of an earlier spending with this key, or nothing.
  std::optional<std::string> spent_on(Transaction& tx, const std::string& customer_id, const std::string& spend_key) {
    auto row = tx.query_one("SELECT spent_on FROM spendings WHERE customer_id = $1 AND spend_key = $2",
                            customer_id, spend_key);
    if (!row) return std::nullopt;
    return row->get<std::string>("spent_on");
  }

  // Why one statement for all that are used up: no round trip for each.
  void empty(Transaction& tx, const std::string& customer_id, const std::vector<std::string>& purchase_ids) {
    std::vector<Json> values = {customer_id};
    std::string marks;
    for (const auto& purchase_id : purchase_ids) {
      values.push_back(purchase_id);
      marks += (marks.empty() ? "$" : ", $") + std::to_string(values.size());
    }
    tx.exec("UPDATE lots SET left_points = 0 WHERE customer_id = $1 AND purchase_id IN (" + marks + ")", values);
  }

  // Why: what a spending leaves of one purchase.
  void set_left(Transaction& tx, const std::string& customer_id, const std::string& purchase_id, long long left) {
    tx.exec("UPDATE lots SET left_points = $1 WHERE customer_id = $2 AND purchase_id = $3",
            left, customer_id, purchase_id);
  }

  // Why: the key is kept, so the same spending is not made again.
  void add_spending(Transaction& tx, const std::string& customer_id, const std::string& spend_key,
                    const std::string& on) {
    tx.exec("INSERT INTO spendings (customer_id, spend_key, spent_on) VALUES ($1, $2, $3)", customer_id, spend_key, on);
  }
};

// Why a struct: earning and spending are rules that join several steps of the store.
struct PointService {
  // Why passed in: the rules use the store and never the database itself.
  PointStore& store;

  // The balance of the purchase's day. Why one transaction: no spending comes between the insert and the sum.
  long long earn(const std::string& customer_id, const std::string& purchase_id, const std::string& earned_on,
                 long long points) {
    auto tx = store.transaction();
    store.lock(tx, customer_id);
    store.add_lot(tx, customer_id, purchase_id, earned_on, points);
    auto lots = store.lots_of(tx, customer_id);
    // Why the stored day: a repeat answers for the day of the first one.
    auto balance = lots.total(lots.day_of(purchase_id));
    tx.commit();
    return balance;
  }

  // The balance after, or nothing if there is not enough. Why one transaction: the points and the spend_key change
  // together.
  std::optional<long long> spend(const std::string& customer_id, const std::string& spend_key, long long points,
                                 const std::string& on) {
    auto tx = store.transaction();
    // Why the lock: two spendings of one customer must not take the same points.
    store.lock(tx, customer_id);
    auto spent_on = store.spent_on(tx, customer_id, spend_key);
    auto lots = store.lots_of(tx, customer_id);
    std::optional<long long> balance;
    if (spent_on) {
      balance = lots.total(*spent_on);
    } else if (auto after = lots.plan(on, points)) {
      std::vector<std::string> empty;
      for (const auto& lot : *after) {
        if (!lot.left) empty.push_back(lot.purchase_id);
      }
      if (!empty.empty()) store.empty(tx, customer_id, empty);
      for (const auto& lot : *after) {
        // Why at most one pass writes: only the last purchase taken from can keep some points.
        if (lot.left) store.set_left(tx, customer_id, lot.purchase_id, lot.left);
      }
      store.add_spending(tx, customer_id, spend_key, on);
      balance = lots.total(on) - points;
    }
    tx.commit();
    return balance;
  }
};
