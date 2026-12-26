// invoice_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (correct): SQL; the shop's row is locked, and the number moves in the same transaction as the invoice.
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
  // Why an insert first: a lock needs a row, and a new shop has none.
  tx.exec("INSERT INTO shops (shop_id, last_number) VALUES ($1, 0) ON CONFLICT (shop_id) DO NOTHING", shop_id);
  auto shop = tx.query_one("SELECT last_number FROM shops WHERE shop_id = $1 FOR UPDATE", shop_id);
  long long last = shop->get<long long>("last_number");
  auto done = tx.query_one("SELECT number FROM invoices WHERE shop_id = $1 AND order_id = $2", shop_id, order_id);
  if (done) return done->get<long long>("number");
  long long number = last + 1;
  tx.exec("INSERT INTO invoices (shop_id, number, order_id, cents) VALUES ($1, $2, $3, $4)",
          shop_id, number, order_id, cents);
  tx.exec("UPDATE shops SET last_number = $1 WHERE shop_id = $2", number, shop_id);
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
