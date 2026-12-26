// payout_worker.cpp -- the worker that makes the payouts of a closed day. Copies are set on the canvas.
// Sample (correct): SQL; it waits for the entries still being saved, then adds up the day in one statement.
#include "katta.h"
using namespace katta;

Sql db("payout_db");

// Why the update first: it waits for every entry that holds its host's row.
// A repeat is harmless: a payout is made once.
void on_message(const Message& msg) {
  const std::string& day = msg.body;
  auto tx = db.begin();
  tx.exec("UPDATE host_days SET sealed = 1 WHERE day = $1", day);
  tx.exec("INSERT INTO payouts (host_id, day, cents) SELECT host_id, day, SUM(cents) FROM entries "
          "WHERE day = $1 GROUP BY host_id, day ON CONFLICT (host_id, day) DO NOTHING", day);
  tx.commit();
}
