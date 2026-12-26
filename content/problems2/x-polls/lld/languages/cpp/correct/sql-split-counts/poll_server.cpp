// poll_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (correct): SQL; one transaction writes the vote and adds to one of 64 rows of its option.
// Why only HTTP here: routes, bodies and status codes; the rules and the queries are in polls.h.
#include "katta.h"
#include "polls.h"
using namespace katta;

// Why made here, at the top: one client for each copy of the server, handed to the only class that uses them.
Sql db("poll_db");
Redis cache("poll_cache");
PollStore store(db, cache);
PollService service(store);

// Why structs: the bodies are declared here; the front door has already checked their types.
struct NewPoll {
  std::string question;
  std::vector<Json> options;
  long long open_minutes;
  static auto fields() {
    return std::tuple(field("question", &NewPoll::question), field("options", &NewPoll::options),
                      field("open_minutes", &NewPoll::open_minutes));
  }
};

struct Vote {
  std::string person_id;
  std::string option;
  static auto fields() { return std::tuple(field("person_id", &Vote::person_id), field("option", &Vote::option)); }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

void setup(Router& app) {
  // Why a random id: any server can make one without asking another.
  app.post("/polls", 201, [](NewPoll body) -> Json {
    if (!Poll::allowed(body.options, body.open_minutes)) fail(400, "invalid_options");
    std::string poll_id = random_id();
    Poll poll{{}, now_ms() / 1000.0 + static_cast<double>(body.open_minutes) * 60};
    for (const Json& option : body.options) poll.options.push_back(option.get<std::string>());
    try {
      store.add_poll(poll_id, body.question, poll);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"poll_id", poll_id}};
  });

  // Why: one vote for each person while the poll is open; 201, 400, 404, 409 or 410.
  app.post("/polls/{poll_id}/votes", 201, [](std::string poll_id, Vote body) -> Json {
    try {
      service.vote(poll_id, body.person_id, body.option);
    } catch (const NotFound&) {
      fail(404, "not_found");
    } catch (const InvalidOption&) {
      fail(400, "invalid_option");
    } catch (const Closed&) {
      fail(410, "closed");
    } catch (const AlreadyVoted&) {
      fail(409, "already_voted");
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"option", body.option}};
  });

  // Why: the votes of each option and their total; 200 or 404.
  app.get("/polls/{poll_id}/result", [](std::string poll_id) -> Json {
    try {
      return service.result(poll_id);
    } catch (const NotFound&) {
      fail(404, "not_found");
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });
}
