// picking_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (wrong): Reads the stock first and writes later.
#include <map>
#include <set>

#include "katta.h"
using namespace katta;

Sql db("picking_db");
// Why 20: a warehouse that lost a race is looked for again; a loop without an end could never answer.
constexpr int MAX_TRIES = 20;
// Why 20: the limit of the problem.
constexpr std::size_t MAX_NEEDS = 20;
// Why 0 to this: the limit of the problem.
constexpr int MAX_COUNT = 1000000;

// Why structs: the bodies are declared here; the front door has already checked their types.
struct Count {
  int count;
  static auto fields() { return std::tuple(field("count", &Count::count)); }
};

struct Order {
  std::string order_key;
  // Why a plain list: needs_ok looks at each entry.
  std::vector<Json> needs;
  static auto fields() {
    return std::tuple(field("order_key", &Order::order_key).length(1, 64), field("needs", &Order::needs));
  }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// Why all before any write: 1 to 20 products, each once, each with a count of 1 to 1,000.
bool needs_ok(const std::vector<Json>& needs) {
  if (needs.empty() || needs.size() > MAX_NEEDS) return false;
  std::set<std::string> seen;
  for (const Json& n : needs) {
    if (!n.is_object() || !n.contains("product") || !n.contains("count")) return false;
    if (!n["product"].is_string() || !n["count"].is_integer()) return false;
    std::string product = n["product"].get<std::string>();
    long long count = n["count"].get<long long>();
    if (product.empty() || product.size() > 64 || count < 1 || count > 1000) return false;
    if (!seen.insert(product).second) return false;
  }
  return true;
}

// Why: one $n for each of `count` values of a statement; `at` is the last number used and moves on.
std::string marks(std::size_t count, int& at) {
  std::string out;
  for (std::size_t i = 0; i < count; ++i) out += (i ? ", $" : "$") + std::to_string(++at);
  return out;
}

// Why: the reservation an order_key already made, if it made one.
std::optional<Json> find_order(const std::string& order_key) {
  auto row = db.query_one("SELECT reservation_id, warehouse_id FROM reservations WHERE order_key = $1", order_key);
  if (!row) return std::nullopt;
  return row->json();
}

// Why one statement: the first warehouse by name that has enough of every product, without reading them one by one.
std::optional<std::string> find_warehouse(const std::vector<Json>& needs) {
  std::string where;
  std::vector<Json> values;
  int at = 0;
  for (const Json& n : needs) {
    if (at) where += " OR ";
    where += "(product = $" + std::to_string(at + 1) + " AND free >= $" + std::to_string(at + 2) + ")";
    at += 2;
    values.push_back(n["product"]);
    values.push_back(n["count"]);
  }
  values.push_back(needs.size());
  auto row = db.query_one("SELECT warehouse_id FROM stock WHERE " + where + " GROUP BY warehouse_id "
                          "HAVING COUNT(*) = $" + std::to_string(at + 1) + " ORDER BY warehouse_id LIMIT 1", values);
  if (!row) return std::nullopt;
  return row->get<std::string>("warehouse_id");
}

// Why: a CASE that gives each product its own count, so one statement changes all rows.
std::string amounts(const std::vector<Json>& needs, std::vector<Json>& values, int& at) {
  std::string out = "CASE product";
  for (const Json& n : needs) {
    out += " WHEN $" + std::to_string(at + 1) + " THEN $" + std::to_string(at + 2);
    at += 2;
    values.push_back(n["product"]);
    values.push_back(n["count"]);
  }
  return out + " END";
}

// Why the order_key is unique: a second request of the same order fails here, inside its transaction.
Json save(const SqlRunner& run, const std::string& order_key, const std::string& warehouse_id,
          const std::vector<Json>& needs) {
  std::string reservation_id = random_id();
  Json pairs = Json::array();
  for (const Json& n : needs) pairs.push_back(Json::array({n["product"], n["count"]}));
  run.exec("INSERT INTO reservations (reservation_id, order_key, warehouse_id, needs, released) "
           "VALUES ($1, $2, $3, $4, FALSE)",
           reservation_id, order_key, warehouse_id, pairs.dump());
  return {{"reservation_id", reservation_id}, {"warehouse_id", warehouse_id}};
}

// The warehouse no longer has enough: undo and look again.
struct Short {};

// The request gave up: too many others were faster.
struct TooBusy {};

// The free counts of the products. Why in product order everywhere: two requests that change several rows of one
// warehouse can then never wait for each other.
std::vector<Row> lock(const SqlRunner& run, const std::string& warehouse_id, const std::vector<Json>& needs) {
  std::vector<Json> values = {warehouse_id};
  for (const Json& n : needs) values.push_back(n["product"]);
  int at = 1;
  return run.query("SELECT product, free FROM stock WHERE warehouse_id = $1 AND product IN (" +
                   marks(needs.size(), at) + ") ORDER BY product", values);
}

// Adds to (or takes from) the counts of the products. Why one statement: all of them change together.
void change(const SqlRunner& run, const std::string& sign, const std::string& warehouse_id,
            const std::vector<Json>& needs) {
  std::vector<Json> values;
  int at = 0;
  std::string amount = amounts(needs, values, at);
  values.push_back(warehouse_id);
  std::string warehouse = "$" + std::to_string(++at);
  for (const Json& n : needs) values.push_back(n["product"]);
  std::string names = marks(needs.size(), at);
  run.exec("UPDATE stock SET free = free " + sign + " " + amount + " WHERE warehouse_id = " + warehouse +
           " AND product IN (" + names + ")", values);
}

// Why read first: the counts are checked in the code and written afterwards.
Json take(const std::string& order_key, const std::string& warehouse_id, const std::vector<Json>& needs) {
  // The flaw: no transaction and no lock, so others change these counts between the check and the update.
  std::map<std::string, int> free;
  for (const Row& row : lock(db, warehouse_id, needs)) free[row.get<std::string>("product")] = row.get<int>("free");
  for (const Json& n : needs)
    if (free[n["product"].get<std::string>()] < n["count"].get<int>()) throw Short{};
  Json answer = save(db, order_key, warehouse_id, needs);
  change(db, "-", warehouse_id, needs);
  return answer;
}

// The reservation of this order, or nothing if no warehouse has all.
std::optional<Json> make(const Order& body) {
  for (int i = 0; i < MAX_TRIES; ++i) {
    auto known = find_order(body.order_key);
    if (known) return known;
    auto warehouse_id = find_warehouse(body.needs);
    // Why read once more: the same order may have taken the last pieces just now.
    if (!warehouse_id) return find_order(body.order_key);
    try {
      return take(body.order_key, *warehouse_id, body.needs);
    } catch (const Short&) {
      // Why nothing to do: someone else was faster; the next pass sees what they left.
    } catch (const IntegrityError&) {
      // Why nothing to do: the same order was saved just now; the next pass finds it.
    }
  }
  throw TooBusy{};
}

// True if there is such a reservation. Why one transaction: the mark and the pieces change together, once.
bool give_back(const std::string& reservation_id) {
  auto tx = db.begin();
  // Why the condition: only one request can turn the mark, and only that one gives the pieces back.
  auto row = tx.query_one("UPDATE reservations SET released = TRUE WHERE reservation_id = $1 AND released = FALSE "
                          "RETURNING warehouse_id, needs", reservation_id);
  if (!row) return tx.query_one("SELECT 1 FROM reservations WHERE reservation_id = $1", reservation_id).has_value();
  std::vector<Json> needs;
  for (const Json& pair : Json::parse(row->get<std::string>("needs")))
    needs.push_back({{"product", pair[0]}, {"count", pair[1]}});
  std::string warehouse_id = row->get<std::string>("warehouse_id");
  lock(tx, warehouse_id, needs);
  change(tx, "+", warehouse_id, needs);
  tx.commit();
  return true;
}

void setup(Router& app) {
  // Why: the free count of one product is replaced; 200 or 400.
  app.put("/warehouses/{warehouse_id}/stock/{product}",
          [](std::string warehouse_id, std::string product, Count body) -> Json {
    if (body.count < 0 || body.count > MAX_COUNT) fail(400, "invalid_count");
    try {
      db.exec("INSERT INTO stock (warehouse_id, product, free) VALUES ($1, $2, $3) "
              "ON CONFLICT (warehouse_id, product) DO UPDATE SET free = EXCLUDED.free",
              warehouse_id, product, body.count);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"count", body.count}};
  });

  // Why: all products from one warehouse or none; 201 or 409.
  app.post("/reservations", 201, [](Order body) -> Json {
    if (!needs_ok(body.needs)) fail(422, "invalid_needs");
    std::optional<Json> answer;
    try {
      answer = make(body);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    } catch (const TooBusy&) {
      fail(503, "unavailable");
    }
    if (!answer) fail(409, "no_warehouse_has_all");
    return *answer;
  });

  // Why: the pieces become free again, once; 200 or 404.
  app.del("/reservations/{reservation_id}", [](std::string reservation_id) -> Json {
    bool found = false;
    try {
      found = give_back(reservation_id);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    if (!found) fail(404, "not_found");
    return {{"released", true}};
  });

  // Why: one row by its key.
  app.get("/warehouses/{warehouse_id}/stock/{product}", [](std::string warehouse_id, std::string product) -> Json {
    std::optional<int> free;
    try {
      auto row = db.query_one("SELECT free FROM stock WHERE warehouse_id = $1 AND product = $2",
                              warehouse_id, product);
      if (row) free = row->get<int>("free");
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    if (!free) fail(404, "not_found");
    return {{"count", *free}};
  });
}
