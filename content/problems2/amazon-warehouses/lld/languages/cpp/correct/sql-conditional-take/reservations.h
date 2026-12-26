// reservations.h -- what an order needs, how stock and reservations are stored and the rule of "all or none".
// No HTTP here.
#pragma once

#include <algorithm>
#include <set>

#include "katta.h"
using namespace katta;

// Why 20: a warehouse that lost a race is looked for again; a loop without an end could never answer.
inline constexpr int MAX_TRIES = 20;
// Why 20: the limit of the problem.
inline constexpr std::size_t MAX_NEEDS = 20;

// The warehouse no longer has enough: undo and look again.
struct Short {};

// Why its own exception: the rule gives up without knowing about status codes.
struct TooBusy {};

// Why: one $n for each of `count` values of a statement; `at` is the last number used and moves on.
inline std::string marks(std::size_t count, int& at) {
  std::string out;
  for (std::size_t i = 0; i < count; ++i) out += (i ? ", $" : "$") + std::to_string(++at);
  return out;
}

// Why a struct: the products of an order, {"product", "count"} each, and what the statements take from them.
struct Needs {
  // Why as sent: nothing is changed, only looked at.
  std::vector<Json> items;

  // Why all before any write: 1 to 20 products, each once, each with a count of 1 to 1,000.
  bool ok() const {
    if (items.empty() || items.size() > MAX_NEEDS) return false;
    std::set<std::string> seen;
    for (const Json& n : items) {
      if (!n.is_object() || !n.contains("product") || !n.contains("count")) return false;
      if (!n["product"].is_string() || !n["count"].is_integer()) return false;
      std::string product = n["product"].get<std::string>();
      long long count = n["count"].get<long long>();
      if (product.empty() || product.size() > 64 || count < 1 || count > 1000) return false;
      if (!seen.insert(product).second) return false;
    }
    return true;
  }

  // Why: the products, added to the values of a statement.
  void add_names(std::vector<Json>& values) const {
    for (const Json& n : items) values.push_back(n["product"]);
  }

  // Why: a CASE that gives each product its own count, so one statement changes all rows.
  std::string amounts(std::vector<Json>& values, int& at) const {
    std::string out = "CASE product";
    for (const Json& n : items) {
      out += " WHEN $" + std::to_string(at + 1) + " THEN $" + std::to_string(at + 2);
      at += 2;
      values.push_back(n["product"]);
      values.push_back(n["count"]);
    }
    return out + " END";
  }

  // Why pairs: a reservation keeps what a release must give back.
  std::string as_json() const {
    Json pairs = Json::array();
    for (const Json& n : items) pairs.push_back(Json::array({n["product"], n["count"]}));
    return pairs.dump();
  }

  // Why: the saved pairs as needs again.
  static Needs from_json(const std::string& text) {
    Needs needs;
    for (const Json& pair : Json::parse(text)) needs.items.push_back({{"product", pair[0]}, {"count", pair[1]}});
    return needs;
  }
};

// What a release needs from the reservation it marked.
struct Released {
  std::string warehouse_id;
  Needs needs;
};

// Why a class: it alone talks to the database, so every query is in one place.
// Why some take `run`: it is the database itself or an open transaction.
class StockStore {
 public:
  // Why passed in: the server makes the client; the store only uses it.
  explicit StockStore(Sql& db) : db_(db) {}

  // Why: the service says which steps happen together or not at all.
  Transaction transaction() { return db_.begin(); }

  // Why one statement: a new row or a new count, without reading first.
  void set_free(const std::string& warehouse_id, const std::string& product, int count) {
    db_.exec("INSERT INTO stock (warehouse_id, product, free) VALUES ($1, $2, $3) "
             "ON CONFLICT (warehouse_id, product) DO UPDATE SET free = EXCLUDED.free",
             warehouse_id, product, count);
  }

  // The free count, if there is one. Why: one row by its key.
  std::optional<int> free(const std::string& warehouse_id, const std::string& product) {
    auto row = db_.query_one("SELECT free FROM stock WHERE warehouse_id = $1 AND product = $2", warehouse_id, product);
    if (!row) return std::nullopt;
    return row->get<int>("free");
  }

  // Why: the reservation an order_key already made, if it made one.
  std::optional<Json> find_order(const std::string& order_key) {
    auto row = db_.query_one("SELECT reservation_id, warehouse_id FROM reservations WHERE order_key = $1", order_key);
    if (!row) return std::nullopt;
    return row->json();
  }

  // Why one statement: the first warehouse by name that has enough of every product, without reading them one by one.
  std::optional<std::string> find_warehouse(const Needs& needs) {
    std::string where;
    std::vector<Json> values;
    int at = 0;
    for (const Json& n : needs.items) {
      if (at) where += " OR ";
      where += "(product = $" + std::to_string(at + 1) + " AND free >= $" + std::to_string(at + 2) + ")";
      at += 2;
      values.push_back(n["product"]);
      values.push_back(n["count"]);
    }
    values.push_back(needs.items.size());
    auto row = db_.query_one("SELECT warehouse_id FROM stock WHERE " + where + " GROUP BY warehouse_id "
                             "HAVING COUNT(*) = $" + std::to_string(at + 1) + " ORDER BY warehouse_id LIMIT 1", values);
    if (!row) return std::nullopt;
    return row->get<std::string>("warehouse_id");
  }

  // Why the order_key is unique: a second request of the same order fails here, inside its transaction.
  Json save(const SqlRunner& run, const std::string& order_key, const std::string& warehouse_id, const Needs& needs) {
    std::string reservation_id = random_id();
    run.exec("INSERT INTO reservations (reservation_id, order_key, warehouse_id, needs, released) "
             "VALUES ($1, $2, $3, $4, FALSE)",
             reservation_id, order_key, warehouse_id, needs.as_json());
    return {{"reservation_id", reservation_id}, {"warehouse_id", warehouse_id}};
  }

  // Locks the rows of the products. Why in product order everywhere: two requests that change several rows of one
  // warehouse can then never wait for each other.
  void lock(const SqlRunner& run, const std::string& warehouse_id, const Needs& needs) {
    std::vector<Json> values = {warehouse_id};
    needs.add_names(values);
    int at = 1;
    run.query("SELECT product, free FROM stock WHERE warehouse_id = $1 AND product IN (" +
              marks(needs.items.size(), at) + ") ORDER BY product FOR UPDATE", values);
  }

  // The number of rows taken. Why the condition: the update itself takes only rows that still have enough.
  int take(const SqlRunner& run, const std::string& warehouse_id, const Needs& needs) {
    std::vector<Json> values;
    int at = 0;
    std::string less = needs.amounts(values, at);
    values.push_back(warehouse_id);
    std::string warehouse = "$" + std::to_string(++at);
    needs.add_names(values);
    std::string names = marks(needs.items.size(), at);
    std::string enough = needs.amounts(values, at);
    return run.exec("UPDATE stock SET free = free - " + less + " WHERE warehouse_id = " + warehouse +
                    " AND product IN (" + names + ") AND free >= " + enough, values);
  }

  // Why one statement: all products of a reservation get their pieces back together.
  void put_back(const SqlRunner& run, const std::string& warehouse_id, const Needs& needs) {
    std::vector<Json> values;
    int at = 0;
    std::string more = needs.amounts(values, at);
    values.push_back(warehouse_id);
    std::string warehouse = "$" + std::to_string(++at);
    needs.add_names(values);
    std::string names = marks(needs.items.size(), at);
    run.exec("UPDATE stock SET free = free + " + more + " WHERE warehouse_id = " + warehouse +
             " AND product IN (" + names + ")", values);
  }

  // The reservation, if this call turned the mark. Why the condition: only one request can turn it.
  std::optional<Released> mark_released(const SqlRunner& run, const std::string& reservation_id) {
    auto row = run.query_one("UPDATE reservations SET released = TRUE WHERE reservation_id = $1 AND released = FALSE "
                             "RETURNING warehouse_id, needs", reservation_id);
    if (!row) return std::nullopt;
    return Released{row->get<std::string>("warehouse_id"), Needs::from_json(row->get<std::string>("needs"))};
  }

  // Why: tells a released reservation from one that never was.
  bool exists(const SqlRunner& run, const std::string& reservation_id) {
    return run.query_one("SELECT 1 FROM reservations WHERE reservation_id = $1", reservation_id).has_value();
  }

 private:
  Sql& db_;
};

// Why a class: reserving and releasing are rules that join several steps of the store.
class ReservationService {
 public:
  // Why passed in: the rules use the store and never the database itself.
  explicit ReservationService(StockStore& store) : store_(store) {}

  // Why no check in the code: the update takes only what is there; the count of rows tells the rest.
  Json take(const std::string& order_key, const std::string& warehouse_id, const Needs& needs) {
    auto tx = store_.transaction();
    // Why first: a second request of the same order stops here and takes nothing.
    Json answer = store_.save(tx, order_key, warehouse_id, needs);
    // Why before the update: the update takes its rows in no promised order.
    store_.lock(tx, warehouse_id, needs);
    // Why an exception: leaving without commit() rolls back the rows already taken and the reservation.
    if (store_.take(tx, warehouse_id, needs) != static_cast<int>(needs.items.size())) throw Short{};
    tx.commit();
    return answer;
  }

  // The reservation of this order, or nothing if no warehouse has all.
  std::optional<Json> make(const std::string& order_key, const Needs& needs) {
    for (int i = 0; i < MAX_TRIES; ++i) {
      auto known = store_.find_order(order_key);
      if (known) return known;
      auto warehouse_id = store_.find_warehouse(needs);
      // Why read once more: the same order may have taken the last pieces just now.
      if (!warehouse_id) return store_.find_order(order_key);
      try {
        return take(order_key, *warehouse_id, needs);
      } catch (const Short&) {
        // Why nothing to do: someone else was faster; the next pass sees what they left.
      } catch (const IntegrityError&) {
        // Why nothing to do: the same order was saved just now; the next pass finds it.
      }
    }
    throw TooBusy{};
  }

  // True if there is such a reservation. Why one transaction: the mark and the pieces change together, once.
  bool release(const std::string& reservation_id) {
    auto tx = store_.transaction();
    // Why only for the request that turned the mark: the pieces are given back once.
    auto turned = store_.mark_released(tx, reservation_id);
    if (!turned) return store_.exists(tx, reservation_id);
    store_.lock(tx, turned->warehouse_id, turned->needs);
    store_.put_back(tx, turned->warehouse_id, turned->needs);
    tx.commit();
    return true;
  }

 private:
  StockStore& store_;
};
