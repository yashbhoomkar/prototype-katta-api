// fare_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (wrong): neither side sees the other.
#include <algorithm>

#include "katta.h"
using namespace katta;

Queue jobs("fare_jobs");
Sql db("fare_db");
// Why this large: an alert that has not fired counts as fired at a price version that never comes.
constexpr long long NEVER = 1LL << 62;

// Why structs: the bodies are declared, and the front door has already checked their types.
struct Alert {
  std::string person_id;
  std::string flight_id;
  long long below_cents;
  static auto fields() {
    return std::tuple(field("person_id", &Alert::person_id), field("flight_id", &Alert::flight_id),
                      field("below_cents", &Alert::below_cents));
  }
};

struct Price {
  long long cents;
  long long changed_at;
  static auto fields() { return std::tuple(field("cents", &Price::cents), field("changed_at", &Price::changed_at)); }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// The flight's row. Why an insert first: the row must be there.
Row lock(Transaction& tx, const std::string& flight_id) {
  tx.exec("INSERT INTO flights (flight_id, version) VALUES ($1, 0) ON CONFLICT (flight_id) DO NOTHING", flight_id);
  // The flaw: no lock, so a new alert and a new price can each miss the other.
  return *tx.query_one("SELECT cents, changed_at, version FROM flights WHERE flight_id = $1", flight_id);
}

// Saves the alert, fired at once when the price is already below its limit.
void save_alert(const std::string& alert_id, const Alert& body) {
  auto tx = db.begin();
  Row flight = lock(tx, body.flight_id);
  auto cents = flight.get<std::optional<long long>>("cents");
  auto version = flight.get<long long>("version");
  bool low = cents && *cents < body.below_cents;
  tx.exec("INSERT INTO alerts (alert_id, person_id, flight_id, below, born, fired, cents) "
          "VALUES ($1, $2, $3, $4, $5, $6, $7)",
          alert_id, body.person_id, body.flight_id, body.below_cents, version, low ? version : NEVER,
          low ? cents : std::nullopt);
  tx.commit();
}

// What counts now.
long long save_price(const std::string& flight_id, long long cents, long long changed_at) {
  auto tx = db.begin();
  Row flight = lock(tx, flight_id);
  auto now = flight.get<std::optional<long long>>("cents");
  auto at = flight.get<std::optional<long long>>("changed_at");
  auto version = flight.get<long long>("version");
  if (!at || changed_at > *at) {
    now = cents;
    version += 1;
    tx.exec("UPDATE flights SET cents = $1, changed_at = $2, version = $3 WHERE flight_id = $4",
            cents, changed_at, version, flight_id);
    // Why in the same transaction: an accepted price is never without its job.
    tx.exec("INSERT INTO unsent (flight_id, version, cents) VALUES ($1, $2, $3)", flight_id, version, cents);
  }
  tx.commit();
  return *now;
}

// Why all of them: an earlier request may have failed between the price and the queue. A job sent twice does no harm.
void send_unsent(const std::string& flight_id, const std::vector<std::string>& waiting) {
  auto rows = db.query("SELECT version, cents FROM unsent WHERE flight_id = $1 ORDER BY version", flight_id);
  for (const auto& row : rows) {
    auto version = row.get<long long>("version");
    jobs.send({{"flight_id", flight_id}, {"cents", row.get<long long>("cents")}, {"version", version},
               {"alerts", waiting}});
    // Why only after the send: the row is the proof that the job is still owed.
    db.exec("DELETE FROM unsent WHERE flight_id = $1 AND version = $2", flight_id, version);
  }
}

// Why `fired`: only alerts that have fired are messages.
std::vector<Row> messages_of(const std::string& person_id) {
  return db.query("SELECT alert_id, cents FROM alerts WHERE person_id = $1 AND fired < $2", person_id, NEVER);
}

void setup(Router& app) {
  // Why a random id: any server can make one.
  app.post("/alerts", 201, [](Alert body) -> Json {
    if (body.below_cents < 1) fail(400, "invalid_price");
    std::string alert_id = random_id();
    try {
      save_alert(alert_id, body);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"alert_id", alert_id}};
  });

  // Why the unsent jobs are sent for every change, also a repeat or an older one: one of them may still be owed.
  app.put("/flights/{flight_id}/price", [](std::string flight_id, Price body) -> Json {
    if (body.cents < 1) fail(400, "invalid_price");
    try {
      // The flaw: the job names only the alerts there were before the price was saved.
      std::vector<std::string> waiting;
      for (const auto& row : db.query("SELECT alert_id FROM alerts WHERE flight_id = $1", flight_id)) {
        waiting.push_back(row.get<std::string>("alert_id"));
      }
      long long cents = save_price(flight_id, body.cents, body.changed_at);
      send_unsent(flight_id, waiting);
      return {{"cents", cents}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    } catch (const QueueUnavailable&) {
      fail(503, "unavailable");
    }
  });

  // Why one lookup: the messages of a person are found by the person.
  app.get("/people/{person_id}/messages", [](std::string person_id) -> Json {
    std::vector<std::pair<std::string, long long>> found;
    try {
      for (const auto& row : messages_of(person_id)) {
        found.emplace_back(row.get<std::string>("alert_id"), row.get<long long>("cents"));
      }
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    std::sort(found.begin(), found.end());
    Json messages = Json::array();
    for (const auto& [alert_id, cents] : found) messages.push_back({{"alert_id", alert_id}, {"cents", cents}});
    return {{"messages", messages}};
  });
}
