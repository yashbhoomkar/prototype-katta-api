// renew_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (wrong): a run also renews the members who were due before its day.
// Why only HTTP here: routes, bodies and status codes; the dates, the rules and the queries are in renewals.h.
#include "katta.h"
#include "renewals.h"
using namespace katta;

Queue jobs("renew_jobs");
// Why made here, at the top: one client for each copy of the server, handed to the only class that uses it.
Sql db("renew_db");
MemberStore store(db);
Memberships memberships(store);

// Why structs: the bodies are declared here; the front door has already checked their types.
struct Join {
  std::string customer_id;
  std::string starts_on;
  static auto fields() {
    return std::tuple(field("customer_id", &Join::customer_id), field("starts_on", &Join::starts_on));
  }
};

struct Run {
  std::string day;
  static auto fields() { return std::tuple(field("day", &Run::day)); }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// Why after the day is saved: the worker only does what was accepted.
void queue_run(const std::string& day) { jobs.send({{"day", day}}); }

void setup(Router& app) {
  // Why the store refuses the second join: two devices can ask at the same moment.
  app.post("/members", 201, [](Join body) -> Json {
    auto start = as_day(body.starts_on);
    if (!start) fail(400, "invalid_day");
    std::string member_id = member_id_of(body.customer_id);
    int anchor = static_cast<int>(static_cast<unsigned>(start->day()));
    std::string paid = iso(month_after(*start, anchor));
    bool first = false;
    try {
      first = store.add(member_id, paid, anchor);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    if (!first) fail(409, "already_member");
    return {{"member_id", member_id}, {"paid_until", paid}};
  });

  // Why only saved and queued: millions of members cannot be renewed while the caller waits.
  app.post("/renewals/run", 202, [](Run body) -> Json {
    if (!as_day(body.day)) fail(400, "invalid_day");
    try {
      store.save_run(body.day);
      queue_run(body.day);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    } catch (const QueueError&) {
      fail(503, "unavailable");
    }
    return {{"day", body.day}};
  });

  // Why one write: from now on no run touches this member.
  app.del("/members/{member_id}", [](std::string member_id) -> Json {
    std::optional<std::string> paid;
    try {
      paid = store.stop(member_id);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    if (!paid) fail(404, "not_found");
    return {{"ends_on", *paid}};
  });

  // Why: a member looks at their membership; 200 or 404.
  app.get("/members/{member_id}", [](std::string member_id) -> Json {
    std::optional<std::pair<bool, std::string>> member;
    try {
      member = memberships.look(member_id);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    if (!member) fail(404, "not_found");
    return {{"active", member->first}, {"paid_until", member->second}};
  });
}
