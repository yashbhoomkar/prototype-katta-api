// payout_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (correct): SQL; entries lock a row of their host and day, and a worker adds up a closed day.
#include <chrono>

#include "katta.h"
using namespace katta;

Sql db("payout_db");
Queue jobs("payout_jobs");

// Why a struct: the body is declared, and the front door has already checked its types.
struct Entry {
  std::string entry_key;
  std::string day;
  long long cents;
  static auto fields() {
    return std::tuple(field("entry_key", &Entry::entry_key), field("day", &Entry::day), field("cents", &Entry::cents));
  }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// Why by hand: only YYYY-MM-DD is the described spelling, and the day must be in the calendar.
bool real_day(const std::string& text) {
  if (text.size() != 10) return false;
  for (std::size_t i = 0; i < text.size(); i++) {
    bool dash = i == 4 || i == 7;
    if (dash ? text[i] != '-' : text[i] < '0' || text[i] > '9') return false;
  }
  int year = std::stoi(text.substr(0, 4));
  std::chrono::year_month_day date{std::chrono::year(year), std::chrono::month(std::stoi(text.substr(5, 2))),
                                   std::chrono::day(std::stoi(text.substr(8, 2)))};
  return year > 0 && date.ok();
}

// Why one lookup by the key: a repeat is answered also when the day is closed.
bool counted_before(Transaction& tx, const std::string& host_id, const Entry& body) {
  return tx.query_one("SELECT 1 FROM entries WHERE host_id = $1 AND day = $2 AND entry_key = $3",
                      host_id, body.day, body.entry_key).has_value();
}

// False if the day is closed. Why the row is made before the check: the worker then finds it and waits for us.
bool count(const std::string& host_id, const Entry& body) {
  db.exec("INSERT INTO host_days (day, host_id, sealed) VALUES ($1, $2, 0) ON CONFLICT (day, host_id) DO NOTHING",
          body.day, host_id);
  auto tx = db.begin();
  tx.query("SELECT sealed FROM host_days WHERE day = $1 AND host_id = $2 FOR UPDATE", body.day, host_id);
  if (counted_before(tx, host_id, body)) {
    tx.commit();
    return true;
  }
  if (tx.query_one("SELECT 1 FROM closed_days WHERE day = $1", body.day)) {
    tx.commit();
    return false;
  }
  tx.exec("INSERT INTO entries (host_id, day, entry_key, cents) VALUES ($1, $2, $3, $4)",
          host_id, body.day, body.entry_key, body.cents);
  tx.commit();
  return true;
}

// Why the job after the saved close: the worker then adds up a day that takes no more entries.
void close(const std::string& day) {
  db.exec("INSERT INTO closed_days (day) VALUES ($1) ON CONFLICT (day) DO NOTHING", day);
  jobs.send(day);
}

// The cents, or nothing.
std::optional<long long> payout(const std::string& host_id, const std::string& day) {
  auto row = db.query_one("SELECT cents FROM payouts WHERE host_id = $1 AND day = $2", host_id, day);
  if (!row) return std::nullopt;
  return row->get<long long>("cents");
}

void setup(Router& app) {
  // Why the store decides: the close can come at the same moment.
  app.post("/hosts/{host_id}/entries", 201, [](std::string host_id, Entry body) -> Json {
    if (!real_day(body.day)) fail(400, "invalid_day");
    bool counted = false;
    try {
      counted = count(host_id, body);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    if (!counted) fail(409, "day_closed");
    return {{"entry_key", body.entry_key}};
  });

  // Why a repeat is safe: a closed day stays closed, and the work after it changes nothing twice.
  app.post("/days/{day}/close", 202, [](std::string day) -> Json {
    if (!real_day(day)) fail(400, "invalid_day");
    try {
      close(day);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    } catch (const QueueUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"day", day}};
  });

  // Why 404 until it is ready: a sum that may still change is never shown.
  app.get("/hosts/{host_id}/payouts/{day}", [](std::string host_id, std::string day) -> Json {
    std::optional<long long> cents;
    try {
      cents = payout(host_id, day);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    if (!cents) fail(404, "not_found");
    return {{"status", "ready"}, {"cents", *cents}};
  });
}
