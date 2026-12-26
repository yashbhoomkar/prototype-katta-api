// push_worker.cpp -- the worker that tells the customer. Copies are set on the canvas.
// Sample (correct): one push for each change, with a key that the push service knows it by.
#include "katta.h"
using namespace katta;

Http push("push");

// Why the Idempotency-Key: the queue may deliver a change twice, and the push service drops the second one.
void on_message(const Message& msg) {
  Json change = msg.json();
  std::string key = change["order_id"].get<std::string>() + ":" + std::to_string(change["seq"].get<int>());
  Json body = {{"customer_id", change["customer_id"]}, {"order_id", change["order_id"]}, {"status", change["status"]}};
  Reply reply = push.post("/pushes", body, {.headers = {{"Idempotency-Key", key}}});
  // Why throw: a push that failed stays on the queue and is tried again.
  reply.expect_ok();
}
