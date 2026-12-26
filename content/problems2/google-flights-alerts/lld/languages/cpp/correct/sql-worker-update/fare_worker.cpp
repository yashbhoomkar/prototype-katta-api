// fare_worker.cpp -- the worker that fires the alerts of a price. Copies are set on the canvas.
// Sample (correct): SQL; one update fires every alert of the flight whose limit is above the price.
#include "katta.h"
using namespace katta;

Sql db("fare_db");

// Why no order of jobs is needed: an alert keeps the earliest price that reaches it, and one made later is left out.
void on_message(const Message& msg) {
  Json job = msg.json();
  auto version = job.at("version").get<long long>();
  auto cents = job.at("cents").get<long long>();
  db.exec("UPDATE alerts SET fired = $1, cents = $2 WHERE flight_id = $3 AND below > $4 AND born < $5 AND fired > $6",
          version, cents, job.at("flight_id").get<std::string>(), cents, version, version);
}
