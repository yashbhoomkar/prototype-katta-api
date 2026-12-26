// job_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (wrong): Accepts the result of an old take.
#include "katta.h"
using namespace katta;

Sql db("job_db");
// Why 16 bytes: an id that nobody hits by chance.
constexpr int ID_BYTES = 16;
// Why: the limits of a hold that the problem sets.
constexpr int MIN_HOLD = 5, MAX_HOLD = 600;

// Why structs: the bodies are declared with their fields; the front door has already checked their types.
struct Job {
  std::string job_key;
  static auto fields() { return std::tuple(field("job_key", &Job::job_key)); }
};

struct Runner {
  std::string runner;
  long long hold_seconds;
  static auto fields() {
    return std::tuple(field("runner", &Runner::runner), field("hold_seconds", &Runner::hold_seconds));
  }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// The job_id that is now held, or nothing. Why SKIP LOCKED: a runner never waits for another one's take.
std::optional<std::string> claim(const std::string& pool_id, const std::string& take_id, long long hold) {
  auto tx = db.begin();
  double now = now_ms() / 1000.0;
  auto row = tx.query_one("SELECT seq, job_id FROM jobs WHERE pool_id = $1 AND done = FALSE AND held_until <= $2 "
                          "ORDER BY seq LIMIT 1 FOR UPDATE SKIP LOCKED", pool_id, now);
  if (!row) return std::nullopt;
  auto job_id = row->get<std::string>("job_id");
  tx.exec("UPDATE jobs SET held_until = $1, take_id = $2 WHERE seq = $3", now + hold, take_id,
          row->get<long long>("seq"));
  tx.exec("INSERT INTO takes (take_id, job_id) VALUES ($1, $2)", take_id, job_id);
  tx.commit();
  return job_id;
}

void setup(Router& app) {
  // Why the insert first: the unique key decides, so two requests with one job_key make one job.
  app.post("/pools/{pool_id}/jobs", 201, [](std::string pool_id, Job body) -> Json {
    auto job_id = random_id(ID_BYTES);
    try {
      if (!db.exec("INSERT INTO jobs (job_id, pool_id, job_key, done, held_until) VALUES ($1, $2, $3, FALSE, 0) "
                   "ON CONFLICT (pool_id, job_key) DO NOTHING", job_id, pool_id, body.job_key)) {
        job_id = db.query_one("SELECT job_id FROM jobs WHERE pool_id = $1 AND job_key = $2", pool_id, body.job_key)
                     ->get<std::string>("job_id");
      }
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"job_id", job_id}};
  });

  // Why one transaction: the job is held and the take is written together, or neither.
  app.post("/pools/{pool_id}/take", [](std::string pool_id, Runner body) -> Json {
    if (body.hold_seconds < MIN_HOLD || body.hold_seconds > MAX_HOLD) fail(400, "invalid_hold");
    auto take_id = random_id(ID_BYTES);
    std::optional<std::string> job_id;
    try {
      job_id = claim(pool_id, take_id, body.hold_seconds);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    if (!job_id) fail(404, "nothing_waiting");
    return {{"job_id", *job_id}, {"take_id", take_id}};
  });

  // Why: a runner says that the job of its take is finished.
  app.post("/takes/{take_id}/done", [](std::string take_id) -> Json {
    try {
      auto row = db.query_one("SELECT job_id FROM takes WHERE take_id = $1", take_id);
      if (!row) fail(404, "not_found");
      auto job_id = row->get<std::string>("job_id");
      // The flaw: the take is not in the condition, so a take that was handed out again still finishes the job.
      if (!db.exec("UPDATE jobs SET done = TRUE WHERE job_id = $1", job_id)) {
        fail(409, "taken_over");
      }
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"done", true}};
  });
}
