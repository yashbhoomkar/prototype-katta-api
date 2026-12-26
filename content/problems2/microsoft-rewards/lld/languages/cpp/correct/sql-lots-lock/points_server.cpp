// points_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (correct): SQL; a row for each purchase; a spending locks the customer while it takes points.
// Why only HTTP here: routes, bodies and status codes; the rules and the queries are in points.h.
#include "katta.h"
#include "points.h"
using namespace katta;

// Why made here: one client for each copy of the server, handed to the only struct that uses it.
PointStore store{Sql("points_db")};
PointService service{store};
// Why: the limit of the problem.
constexpr int MAX_POINTS = 100000;

// Why structs: the bodies are declared with their limits; the front door has already checked them.
struct Purchase {
  std::string purchase_id;
  long long points;
  std::string earned_on;
  static auto fields() {
    return std::tuple(field("purchase_id", &Purchase::purchase_id).length(1, 64), field("points", &Purchase::points),
                      field("earned_on", &Purchase::earned_on));
  }
};

struct Spending {
  std::string spend_key;
  long long points;
  std::string on;
  static auto fields() {
    return std::tuple(field("spend_key", &Spending::spend_key).length(1, 64),
                      // Why at least 1: spending nothing or less would add points.
                      field("points", &Spending::points).min(1), field("on", &Spending::on));
  }
};

// Why a struct: the query value of a balance.
struct Day {
  std::string day;
  static auto fields() { return std::tuple(field("day", &Day::day)); }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

void setup(Router& app) {
  // Why: the points of one purchase, counted once; 201 or 400.
  app.post("/customers/{customer_id}/points", 201, [](std::string customer_id, Purchase body) -> Json {
    if (body.points < 1 || body.points > MAX_POINTS) fail(400, "invalid_points");
    if (!as_date(body.earned_on)) fail(422, "invalid_date");
    try {
      return {{"balance", service.earn(customer_id, body.purchase_id, body.earned_on, body.points)}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });

  // Why: takes the points that end first, once for a spend_key; 201 or 409.
  app.post("/customers/{customer_id}/spend", 201, [](std::string customer_id, Spending body) -> Json {
    if (!as_date(body.on)) fail(422, "invalid_date");
    try {
      auto balance = service.spend(customer_id, body.spend_key, body.points, body.on);
      if (!balance) fail(409, "not_enough");
      return {{"balance", *balance}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });

  // Why: the balance of a day and how much of it ends first.
  app.get("/customers/{customer_id}/points", [](std::string customer_id, Query<Day> query) -> Json {
    if (!as_date(query->day)) fail(400, "invalid_day");
    try {
      auto [balance, ending_next] = store.lots_of(store.db, customer_id).ending_next(query->day);
      return {{"balance", balance}, {"ending_next", ending_next}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });
}
