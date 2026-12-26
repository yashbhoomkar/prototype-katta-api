// order_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (correct): SQL; a change locks the row of the order, then looks and writes.
#include "katta.h"
using namespace katta;

Sql db("order_db");

// Why a struct: the body is declared with its field; the front door has already checked its types.
struct Order {
  std::string customer_id;
  static auto fields() { return std::tuple(field("customer_id", &Order::customer_id)); }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const std::string& code) { throw HttpError(status, {{"error", code}}); }

// Why one function for both: start and cancel are the same step with another target.
Json change(const std::string& order_id, const std::string& wanted) {
  try {
    auto tx = db.begin();
    // Why FOR UPDATE: the other side waits here, and then sees the state that won.
    auto row = tx.query_one("SELECT status FROM orders WHERE order_id = $1 FOR UPDATE", order_id);
    if (!row) fail(404, "not_found");
    auto status = row->get<std::string>("status");
    if (status == "placed") {
      tx.exec("UPDATE orders SET status = $1 WHERE order_id = $2", wanted, order_id);
    } else if (status != wanted) {
      fail(409, status);
    }
    tx.commit();
    return {{"status", wanted}};
  } catch (const DbUnavailable&) {
    fail(503, "unavailable");
  }
}

void setup(Router& app) {
  // Why: a new order in the state placed; 201.
  app.post("/orders", 201, [](Order body) -> Json {
    // Why 12 random bytes: two orders must never get the same id, and nobody should guess one.
    auto order_id = random_id(12);
    try {
      db.exec("INSERT INTO orders (order_id, customer_id, status) VALUES ($1, $2, 'placed')",
              order_id, body.customer_id);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"order_id", order_id}, {"status", "placed"}};
  });

  // Why: the warehouse's side; 200, 404 or 409.
  app.post("/orders/{order_id}/start", [](std::string order_id) -> Json { return change(order_id, "started"); });

  // Why: the customer's side; 200, 404 or 409.
  app.post("/orders/{order_id}/cancel", [](std::string order_id) -> Json { return change(order_id, "cancelled"); });

  // Why: the state of one order.
  app.get("/orders/{order_id}", [](std::string order_id) -> Json {
    try {
      auto row = db.query_one("SELECT status FROM orders WHERE order_id = $1", order_id);
      if (!row) fail(404, "not_found");
      return {{"status", row->get<std::string>("status")}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });
}
