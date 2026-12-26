// order_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (correct): a SQL row per order, a change written only from the step before, a status cache that only moves
// forward, and a queue for the pushes.
// Why only HTTP here: routes, bodies and status codes; the rules, the queries, the cache and the queue are in orders.h.
#include <algorithm>

#include "katta.h"
#include "orders.h"
using namespace katta;

// Why made here, at the top: one client of each for a copy of the server, handed to the only class that uses it.
Sql db("orders_db");
Redis status_cache("status_cache");
Queue changes_queue("changes");
OrderStore store(db);
StatusCache cache(status_cache);
Changes changes(changes_queue);
OrderService orders(store, cache, changes);

// Why structs: the bodies are declared here; the front door has already checked their types.
struct NewOrder {
  std::string customer_id;
  std::string restaurant_id;
  std::string idempotency_key;
  static auto fields() {
    return std::tuple(field("customer_id", &NewOrder::customer_id), field("restaurant_id", &NewOrder::restaurant_id),
                      field("idempotency_key", &NewOrder::idempotency_key));
  }
};

struct NewStatus {
  std::string status;
  static auto fields() { return std::tuple(field("status", &NewStatus::status)); }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// Why one builder: three endpoints answer the same shape.
Json view(const std::string& order_id, int seq) {
  return {{"order_id", order_id}, {"status", STATUSES[seq - 1]}, {"seq", seq}};
}

// Why: a text of blanks names nothing.
bool blank(const std::string& value) { return value.find_first_not_of(" \t\n\r\f\v") == std::string::npos; }

void setup(Router& app) {
  // Why: the app asks where an order is; 200 or 404.
  app.get("/orders/{order_id}/status", [](std::string order_id) -> Json {
    try {
      return view(order_id, orders.status(order_id));
    } catch (const NotFound&) {
      fail(404, "not_found");
    } catch (const DbUnavailable&) {
      // Why 503: a database that cannot be reached is not the caller's mistake, and nothing may be reported done.
      fail(503, "unavailable");
    }
  });

  // Why no history table: no step can be skipped, so an order at step n has had exactly the first n.
  app.get("/orders/{order_id}/history", [](std::string order_id) -> Json {
    int seq = 0;
    try {
      seq = store.load(order_id).seq;
    } catch (const NotFound&) {
      fail(404, "not_found");
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    Json events = Json::array();
    for (int i = 1; i <= seq; ++i) events.push_back({{"status", STATUSES[i - 1]}, {"seq", i}});
    return {{"order_id", order_id}, {"events", events}};
  });

  // Why: a customer orders; 200, 400 or 409.
  app.post("/orders", [](NewOrder body) -> Json {
    // Why before anything is stored: a refused request must not use up its key.
    if (blank(body.customer_id) || blank(body.restaurant_id) || blank(body.idempotency_key)) fail(400, "invalid_order");
    try {
      At order = orders.place(body.customer_id, body.restaurant_id, body.idempotency_key);
      return view(order.order_id, order.seq);
    } catch (const KeyReused&) {
      fail(409, "key_reused");
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });

  // Why: the order moves one step on; 200, 400, 404 or 409.
  app.put("/orders/{order_id}/status", [](std::string order_id, NewStatus body) -> Json {
    auto found = std::find(STATUSES.begin(), STATUSES.end(), body.status);
    if (found == STATUSES.end()) fail(400, "invalid_status");
    try {
      return view(order_id, orders.change(order_id, static_cast<int>(found - STATUSES.begin()) + 1));
    } catch (const NotFound&) {
      fail(404, "not_found");
    } catch (const BadTransition&) {
      fail(409, "bad_transition");
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    } catch (const QueueError&) {
      // Why 503 for the queue too: the courier then sends the status again, which sends the message again.
      fail(503, "unavailable");
    }
  });
}
