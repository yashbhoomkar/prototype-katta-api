// order_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (wrong): Promises another page after a full one.
#include "katta.h"
using namespace katta;

Sql db("order_db");
// Why 50: the page size of the problem.
constexpr std::size_t PAGE = 50;
// Why: the largest time the problem takes.
constexpr long long LATEST = 100000000000;

// Why structs: the body and the query are declared here; the front door has already checked their types.
struct Order {
  std::string order_id;
  std::string seller;
  long long placed_at;
  static auto fields() {
    return std::tuple(field("order_id", &Order::order_id), field("seller", &Order::seller),
                      field("placed_at", &Order::placed_at));
  }
};

struct Page {
  std::string after;
  static auto fields() { return std::tuple(field("after", &Page::after).or_else("start")); }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// Why before any write: a refused order must leave nothing behind.
void check(const Order& body) {
  if (body.placed_at < 0 || body.placed_at > LATEST) fail(400, "invalid_time");
}

// The last order shown.
struct Last {
  long long placed_at;
  std::string order_id;
};

// The last order shown, or nothing for the first page. Why both values: two orders can share a time.
std::optional<Last> position(const std::string& after) {
  if (after == "start") return std::nullopt;
  // The form is 1 to 12 digits, "_", and an order id.
  std::size_t line = after.find('_');
  if (line == std::string::npos || line < 1 || line > 12 || line + 1 == after.size() ||
      after.find_first_not_of("0123456789") != line || after.find('\n') != std::string::npos)
    fail(400, "invalid_page");
  return Last{std::stoll(after.substr(0, line)), after.substr(line + 1)};
}

// One page of up to PAGE + 1 rows. Why one row more: it tells whether an older order exists.
Json answer(const std::vector<Row>& rows) {
  Json orders = Json::array();
  for (std::size_t i = 0; i < rows.size() && i < PAGE; ++i) orders.push_back({{"order_id", rows[i]["order_id"]}});
  std::string next = "end";
  // The flaw: a full page is taken to have a next one, also when no older order exists.
  if (orders.size() == PAGE) {
    const Row& last = rows[PAGE - 1];
    next = std::to_string(last.get<long long>("placed_at")) + "_" + last.get<std::string>("order_id");
  }
  return {{"orders", orders}, {"next", next}};
}

void setup(Router& app) {
  // Why one statement: the key lets only the first report of an order in.
  app.post("/customers/{customer_id}/orders", 201, [](std::string customer_id, Order body) -> Json {
    check(body);
    try {
      db.exec("INSERT INTO orders (customer_id, order_id, seller, placed_at) VALUES ($1, $2, $3, $4) "
              "ON CONFLICT (customer_id, order_id) DO NOTHING",
              customer_id, body.order_id, body.seller, body.placed_at);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"order_id", body.order_id}};
  });

  // Why after the last order and not by a count: a new order then moves no page.
  app.get("/customers/{customer_id}/orders", [](std::string customer_id, Query<Page> page) -> Json {
    auto last = position(page->after);
    std::string query = "SELECT placed_at, order_id FROM orders WHERE customer_id = $1 ";
    std::vector<Json> values = {customer_id};
    if (last) {
      query += "AND (placed_at < $2 OR (placed_at = $3 AND order_id < $4)) ";
      values.insert(values.end(), {last->placed_at, last->placed_at, last->order_id});
    }
    values.push_back(PAGE + 1);
    query += "ORDER BY placed_at DESC, order_id DESC LIMIT $" + std::to_string(values.size());
    try {
      return answer(db.query(query, values));
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });
}
