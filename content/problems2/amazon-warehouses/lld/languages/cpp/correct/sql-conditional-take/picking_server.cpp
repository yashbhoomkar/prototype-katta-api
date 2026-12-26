// picking_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (correct): SQL; one conditional update takes every product, and the transaction is undone if one is missing.
// Why only HTTP here: routes, bodies and status codes; the rules and the queries are in reservations.h.
#include "katta.h"
#include "reservations.h"
using namespace katta;

// Why made here, at the top: one client for each copy of the server, handed to the only class that uses it.
Sql db("picking_db");
StockStore store(db);
ReservationService service(store);
// Why 0 to this: the limit of the problem.
constexpr int MAX_COUNT = 1000000;

// Why structs: the bodies are declared here; the front door has already checked their types.
struct Count {
  int count;
  static auto fields() { return std::tuple(field("count", &Count::count)); }
};

struct Order {
  std::string order_key;
  // Why a plain list: Needs::ok looks at each entry.
  std::vector<Json> needs;
  static auto fields() {
    return std::tuple(field("order_key", &Order::order_key).length(1, 64), field("needs", &Order::needs));
  }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

void setup(Router& app) {
  // Why: the free count of one product is replaced; 200 or 400.
  app.put("/warehouses/{warehouse_id}/stock/{product}",
          [](std::string warehouse_id, std::string product, Count body) -> Json {
    if (body.count < 0 || body.count > MAX_COUNT) fail(400, "invalid_count");
    try {
      store.set_free(warehouse_id, product, body.count);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"count", body.count}};
  });

  // Why: all products from one warehouse or none; 201 or 409.
  app.post("/reservations", 201, [](Order body) -> Json {
    Needs needs{body.needs};
    if (!needs.ok()) fail(422, "invalid_needs");
    std::optional<Json> answer;
    try {
      answer = service.make(body.order_key, needs);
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
      found = service.release(reservation_id);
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
      free = store.free(warehouse_id, product);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    if (!free) fail(404, "not_found");
    return {{"count", *free}};
  });
}
