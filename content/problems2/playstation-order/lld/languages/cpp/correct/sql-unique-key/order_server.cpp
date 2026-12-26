// order_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (correct): SQL; one insert that a unique key on request_key lets through only once.
#include "katta.h"
using namespace katta;

Sql db("order_db");
// Why 16 bytes: an id that nobody hits by chance, so nobody can look at another order.
constexpr int ID_BYTES = 16;

// Why a struct: the body is declared with its types; the front door has already checked them.
struct Order {
  std::string customer_id;
  std::string store_id;
  std::vector<std::string> product_ids;
  std::string request_key;
  static auto fields() {
    return std::tuple(field("customer_id", &Order::customer_id), field("store_id", &Order::store_id),
                      field("product_ids", &Order::product_ids), field("request_key", &Order::request_key));
  }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// Why before anything is saved: a refused order must not use up its key.
void check(const Order& body) {
  if (body.product_ids.empty()) fail(400, "empty_order");
}

void setup(Router& app) {
  // Why one statement: the order and its key are one row, so both are saved or neither.
  app.post("/orders", 201, [](Order body) -> Json {
    check(body);
    const std::string order_id = random_id(ID_BYTES);
    const std::string products = Json(body.product_ids).dump();
    try {
      if (db.exec("INSERT INTO orders (order_id, request_key, customer_id, store_id, product_ids) "
                  "VALUES ($1, $2, $3, $4, $5) ON CONFLICT (request_key) DO NOTHING",
                  order_id, body.request_key, body.customer_id, body.store_id, products))
        return {{"order_id", order_id}, {"status", "accepted"}};
      // Why a read only for a repeat: it gives the first answer, or tells that the key was used for something else.
      auto old = db.query_one("SELECT order_id, customer_id, store_id, product_ids FROM orders WHERE request_key = $1",
                              body.request_key);
      if (old->get<std::string>("customer_id") != body.customer_id ||
          old->get<std::string>("store_id") != body.store_id || old->get<std::string>("product_ids") != products)
        fail(409, "key_reused");
      return {{"order_id", old->get<std::string>("order_id")}, {"status", "accepted"}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });

  // Why one row by its key: the order is all on it.
  app.get("/orders/{order_id}", [](std::string order_id) -> Json {
    try {
      auto row = db.query_one("SELECT product_ids FROM orders WHERE order_id = $1", order_id);
      if (!row) fail(404, "not_found");
      return {{"order_id", order_id}, {"status", "accepted"},
              {"product_ids", Json::parse(row->get<std::string>("product_ids"))}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });
}
