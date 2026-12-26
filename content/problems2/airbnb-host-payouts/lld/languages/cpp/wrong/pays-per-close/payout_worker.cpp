// payout_worker.cpp -- the worker that makes the payouts of a closed day. Copies are set on the canvas.
// Sample (wrong): makes a payout for every close.
#include "katta.h"
using namespace katta;

Sql db("payout_db");

// Why the update first: it waits for every entry that holds its host's row.
void on_message(const Message& msg) {
  const std::string& day = msg.body;
  auto tx = db.begin();
  tx.exec("UPDATE host_days SET sealed = 1 WHERE day = $1", day);
  // The flaw: a repeat adds the day's sum to the payout again.
  tx.exec("INSERT INTO payouts (host_id, day, cents) SELECT host_id, day, SUM(cents) FROM entries "
          "WHERE day = $1 GROUP BY host_id, day "
          "ON CONFLICT (host_id, day) DO UPDATE SET cents = payouts.cents + EXCLUDED.cents", day);
  tx.commit();
}
