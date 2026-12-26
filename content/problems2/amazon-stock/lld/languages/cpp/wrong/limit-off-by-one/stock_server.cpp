// stock_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (wrong): refuses a stock of exactly 10,000, which the problem allows.
#include "katta.h"
using namespace katta;

Sql db("stock_db");
// The flaw: one less than the limit of the problem.
constexpr int MAX_STOCK = 9999;

// Why structs: the bodies are declared with their limits; the front door has already checked them.
struct Stock {
  int count;
  static auto fields() { return std::tuple(field("count", &Stock::count)); }
};

struct Sale {
  std::string order_id;
  int count;
  static auto fields() {
    return std::tuple(
        // Why the lengths: an empty id cannot name an order.
        field("order_id", &Sale::order_id).length(1, 64),
        // Why at least 1: a sale of nothing or less would put pieces back.
        field("count", &Sale::count).min(1));
  }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// Takes pieces for an order and returns what is left. Why one transaction: the stock and the order change together, or
// not at all. It rolls back by itself when the function is left without commit().
int take(const std::string& product_id, const std::string& order_id, int count) {
  auto tx = db.begin();
  auto row = tx.query_one("SELECT left_count FROM products WHERE product_id = $1 FOR UPDATE", product_id);
  if (!row) fail(404, "not_found");
  // Why before the stock: an order that already has its pieces gets its answer also when nothing is left.
  auto old = tx.query_one("SELECT left_after FROM orders WHERE product_id = $1 AND order_id = $2", product_id, order_id);
  if (old) return old->get<int>("left_after");

  int left = row->get<int>("left_count") - count;
  if (left < 0) fail(409, "sold_out");
  tx.exec("UPDATE products SET left_count = $1 WHERE product_id = $2", left, product_id);
  tx.exec("INSERT INTO orders (product_id, order_id, left_after) VALUES ($1, $2, $3)", product_id, order_id, left);
  tx.commit();
  return left;
}

void setup(Router& app) {
  // Why: the warehouse says how many there are now; 200 or 400.
  app.put("/products/{product_id}/stock", [](std::string product_id, Stock body) -> Json {
    if (body.count < 0 || body.count > MAX_STOCK) fail(400, "invalid_count");
    try {
      db.exec("INSERT INTO products (product_id, left_count) VALUES ($1, $2) "
              "ON CONFLICT (product_id) DO UPDATE SET left_count = EXCLUDED.left_count", product_id, body.count);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"product_id", product_id}, {"left", body.count}};
  });

  // Why: takes pieces for an order, once; 201, 404 or 409.
  app.post("/products/{product_id}/sales", 201, [](std::string product_id, Sale body) -> Json {
    try {
      return {{"left", take(product_id, body.order_id, body.count)}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });

  // Why: the number on the product page.
  app.get("/products/{product_id}/stock", [](std::string product_id) -> Json {
    try {
      auto row = db.query_one("SELECT left_count FROM products WHERE product_id = $1", product_id);
      if (!row) fail(404, "not_found");
      return {{"left", row->get<int>("left_count")}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });
}
