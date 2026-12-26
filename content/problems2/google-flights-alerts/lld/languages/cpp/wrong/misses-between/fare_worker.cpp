// fare_worker.cpp -- the worker that fires the alerts of a price. Copies are set on the canvas.
// Sample (wrong): neither side sees the other.
#include "katta.h"
using namespace katta;

Sql db("fare_db");

// Why no order of jobs is needed: an alert keeps the earliest price that reaches it, and one made later is left out.
void on_message(const Message& msg) {
  Json job = msg.json();
  auto version = job.at("version").get<long long>();
  auto cents = job.at("cents").get<long long>();
  // The flaw: only the alerts named in the job are fired.
  for (const auto& alert_id : job.at("alerts").get<std::vector<std::string>>()) {
    db.exec("UPDATE alerts SET fired = $1, cents = $2 WHERE flight_id = $3 AND below > $4 AND fired > $5 "
            "AND alert_id = $6",
            version, cents, job.at("flight_id").get<std::string>(), cents, version, alert_id);
  }
}
