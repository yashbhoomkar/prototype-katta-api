// line_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (wrong): Calls the first group, also when it does not fit.
#include "katta.h"
using namespace katta;

Sql db("line_db");
// Why 100: the limit of the problem.
constexpr int MAX_WAITING = 100;
// Why 12 bytes: an id that nobody hits by chance, so nobody can look at another group.
constexpr int ID_BYTES = 12;

// Why structs: the bodies are declared with their fields; the front door has already checked their types.
struct Group {
  std::string name;
  long long people;
  static auto fields() { return std::tuple(field("name", &Group::name), field("people", &Group::people)); }
};

struct Table {
  long long seats;
  static auto fields() { return std::tuple(field("seats", &Table::seats)); }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// Why an insert first: a lock needs a row, and a new restaurant has none.
void lock(Transaction& tx, const std::string& restaurant_id) {
  tx.exec("INSERT INTO restaurants (restaurant_id) VALUES ($1) ON CONFLICT (restaurant_id) DO NOTHING", restaurant_id);
  tx.query("SELECT restaurant_id FROM restaurants WHERE restaurant_id = $1 FOR UPDATE", restaurant_id);
}

void setup(Router& app) {
  // Why one transaction: the count and the insert must not let a 101st group in.
  app.post("/restaurants/{restaurant_id}/line", 201, [](std::string restaurant_id, Group body) -> Json {
    auto guest_id = random_id(ID_BYTES);
    long long waiting = 0;
    try {
      auto tx = db.begin();
      lock(tx, restaurant_id);
      waiting = tx.query_one("SELECT COUNT(*) FROM guests WHERE restaurant_id = $1 AND state = 'waiting'",
                             restaurant_id)->get<long long>(0);
      if (waiting < MAX_WAITING) {
        tx.exec("INSERT INTO guests (guest_id, restaurant_id, name, people) VALUES ($1, $2, $3, $4)",
                guest_id, restaurant_id, body.name, body.people);
      }
      tx.commit();
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    if (waiting >= MAX_WAITING) fail(409, "line_closed");
    return {{"guest_id", guest_id}, {"place", waiting + 1}};
  });

  // Why FOR UPDATE on the group too: a group that leaves at this moment must not be called.
  app.post("/restaurants/{restaurant_id}/call", [](std::string restaurant_id, Table body) -> Json {
    std::optional<Row> row;
    try {
      auto tx = db.begin();
      lock(tx, restaurant_id);
      // The flaw: the group's size is not compared with the seats; $2 > 0 is true for every group.
      row = tx.query_one("SELECT guest_id FROM guests WHERE restaurant_id = $1 AND state = 'waiting' AND $2 > 0 "
                         "ORDER BY seq LIMIT 1 FOR UPDATE", restaurant_id, body.seats);
      if (row) tx.exec("UPDATE guests SET state = 'called' WHERE guest_id = $1", (*row)["guest_id"]);
      tx.commit();
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    if (!row) fail(404, "nobody_fits");
    return {{"guest_id", (*row)["guest_id"]}};
  });

  // Why the state in the condition: a called group stays called.
  app.del("/line/{guest_id}", [](std::string guest_id) -> Json {
    try {
      if (!db.query_one("SELECT 1 FROM guests WHERE guest_id = $1", guest_id)) fail(404, "not_found");
      db.exec("UPDATE guests SET state = 'left' WHERE guest_id = $1 AND state = 'waiting'", guest_id);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"left", true}};
  });

  // Why one statement: the state and the count are then of the same moment.
  app.get("/line/{guest_id}", [](std::string guest_id) -> Json {
    try {
      auto row = db.query_one("SELECT g.state, (SELECT COUNT(*) FROM guests a WHERE a.restaurant_id = g.restaurant_id "
                              "AND a.state = 'waiting' AND a.seq <= g.seq) FROM guests g WHERE g.guest_id = $1",
                              guest_id);
      if (!row) fail(404, "not_found");
      auto state = row->get<std::string>(0);
      long long place = state == "waiting" ? row->get<long long>(1) : 0;
      return {{"place", place}, {"called", state == "called"}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });
}
