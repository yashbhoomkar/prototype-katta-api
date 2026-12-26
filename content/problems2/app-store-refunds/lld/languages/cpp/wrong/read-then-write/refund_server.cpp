// refund_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (wrong): Reads the state first and writes later.
#include "katta.h"
using namespace katta;

Sql db("refund_db");
// Why 16 bytes: an id that nobody hits by chance, so nobody can look at another request.
constexpr int ID_BYTES = 16;
// Why: the limits the problem sets; up to AUTO_CENTS is paid without an agent.
constexpr int MIN_CENTS = 1, AUTO_CENTS = 500, MAX_CENTS = 1000000;

// Why structs: the bodies are declared with their fields; the front door has already checked their types.
struct Ask {
  std::string purchase_id;
  long long cents;
  std::string reason;
  static auto fields() {
    return std::tuple(field("purchase_id", &Ask::purchase_id), field("cents", &Ask::cents),
                      field("reason", &Ask::reason));
  }
};

struct Decision {
  std::string agent;
  bool approve;
  static auto fields() { return std::tuple(field("agent", &Decision::agent), field("approve", &Decision::approve)); }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// Why checked here: a refused amount saves nothing.
std::string first_status(long long cents) {
  if (cents < MIN_CENTS || cents > MAX_CENTS) fail(400, "invalid_amount");
  return cents <= AUTO_CENTS ? "approved" : "waiting";
}

void setup(Router& app) {
  // Why ON CONFLICT: the database finds the earlier request and writes the new one in one step.
  app.post("/refunds", 201, [](Ask body) -> Json {
    auto status = first_status(body.cents);
    auto refund_id = random_id(ID_BYTES);
    int saved = 0;
    try {
      saved = db.exec("INSERT INTO refunds (refund_id, purchase_id, cents, reason, status) VALUES ($1, $2, $3, $4, $5) "
                      "ON CONFLICT (purchase_id) DO NOTHING",
                      refund_id, body.purchase_id, body.cents, body.reason, status);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    if (!saved) fail(409, "already_asked");
    return {{"refund_id", refund_id}, {"status", status}};
  });

  // Why two answers: an unknown id and a request that is already decided.
  app.post("/refunds/{refund_id}/decision", [](std::string refund_id, Decision body) -> Json {
    std::string status = body.approve ? "approved" : "refused";
    try {
      // The flaw: the state is read first and written later, so two agents can both find it waiting.
      auto changed = db.query_one("SELECT 1 FROM refunds WHERE refund_id = $1 AND status = 'waiting'", refund_id);
      if (changed) {
        db.exec("UPDATE refunds SET status = $1, agent = $2 WHERE refund_id = $3", status, body.agent, refund_id);
      } else {
        // Why a second look: it tells an unknown id from a request that is already decided.
        if (!db.query_one("SELECT 1 FROM refunds WHERE refund_id = $1", refund_id)) fail(404, "not_found");
        fail(409, "already_decided");
      }
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"status", status}};
  });

  // Why one row by its key: a look needs nothing else.
  app.get("/refunds/{refund_id}", [](std::string refund_id) -> Json {
    try {
      auto row = db.query_one("SELECT status, cents FROM refunds WHERE refund_id = $1", refund_id);
      if (!row) fail(404, "not_found");
      return {{"status", row->get<std::string>("status")}, {"cents", row->get<long long>("cents")}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });
}
