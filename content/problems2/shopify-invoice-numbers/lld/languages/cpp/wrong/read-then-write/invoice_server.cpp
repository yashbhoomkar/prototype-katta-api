// invoice_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (wrong): Reads the last number and writes the next one.
#include "katta.h"
using namespace katta;

Sql db("invoice_db");
// Why: the limit of the problem.
constexpr int MAX_CENTS = 100000000;

// Why a struct: the body is declared here; the front door has already checked its types.
struct Invoice {
  std::string order_id;
  long long cents;
  static auto fields() { return std::tuple(field("order_id", &Invoice::order_id), field("cents", &Invoice::cents)); }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// Why one transaction: a number is used only if its invoice is saved, so a crash leaves no gap.
long long number_for(const std::string& shop_id, const std::string& order_id, long long cents) {
  auto tx = db.begin();
  auto done = tx.query_one("SELECT number FROM invoices WHERE shop_id = $1 AND order_id = $2", shop_id, order_id);
  if (done) return done->get<long long>("number");
  // The flaw: nothing is locked, so two orders at once read the same last number.
  auto top = tx.query_one("SELECT COALESCE(MAX(number), 0) FROM invoices WHERE shop_id = $1", shop_id);
  long long number = top->get<long long>(0) + 1;
  tx.exec("INSERT INTO invoices (shop_id, number, order_id, cents) VALUES ($1, $2, $3, $4)",
          shop_id, number, order_id, cents);
  tx.commit();
  return number;
}

void setup(Router& app) {
  // Why the amount first: a refused invoice must not use a number.
  app.post("/shops/{shop_id}/invoices", 201, [](std::string shop_id, Invoice body) -> Json {
    if (body.cents < 1 || body.cents > MAX_CENTS) fail(400, "invalid_amount");
    try {
      return {{"number", number_for(shop_id, body.order_id, body.cents)}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });

  // Why one row: the key is the shop and the number.
  app.get("/shops/{shop_id}/invoices/{number}", [](std::string shop_id, long long number) -> Json {
    try {
      auto row = db.query_one("SELECT order_id, cents FROM invoices WHERE shop_id = $1 AND number = $2",
                              shop_id, number);
      if (!row) fail(404, "not_found");
      return {{"order_id", (*row)["order_id"]}, {"cents", (*row)["cents"]}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });
}
