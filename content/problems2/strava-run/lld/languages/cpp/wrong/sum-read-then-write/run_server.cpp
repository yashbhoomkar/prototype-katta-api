// run_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (wrong): Reads the sum without a lock, adds and writes it back.
#include "katta.h"
using namespace katta;

Sql db("run_db");
// Why: the limit of one part that the problem sets.
constexpr int MAX_METRES = 2000;

// Why structs: the bodies are declared with their fields; the front door has already checked their types.
struct Run {
  std::string runner_id;
  static auto fields() { return std::tuple(field("runner_id", &Run::runner_id)); }
};

struct Part {
  long long part_no;
  long long metres;
  static auto fields() { return std::tuple(field("part_no", &Part::part_no), field("metres", &Part::metres)); }
};

struct Finish {
  long long part_count;
  static auto fields() { return std::tuple(field("part_count", &Finish::part_count)); }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// The run's row (metres, finished), held until the transaction ends. Why: a part and the finish must take turns.
Row hold(Transaction& tx, const std::string& run_id) {
  auto row = tx.query_one("SELECT metres, finished FROM runs WHERE run_id = $1 FOR UPDATE", run_id);
  if (!row) fail(404, "not_found");
  return *row;
}

void setup(Router& app) {
  // Why: a new run without parts; 201.
  app.post("/runs", 201, [](Run body) -> Json {
    // Why 12 random bytes: two runs must never get the same id, and nobody should guess one.
    auto run_id = random_id(12);
    try {
      db.exec("INSERT INTO runs (run_id, runner_id, metres, finished) VALUES ($1, $2, 0, FALSE)",
              run_id, body.runner_id);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"run_id", run_id}};
  });

  // Why: saves a part once; 201, 400, 404 or 409.
  app.post("/runs/{run_id}/parts", 201, [](std::string run_id, Part body) -> Json {
    // Why before the store: a refused part saves nothing.
    if (body.metres < 0 || body.metres > MAX_METRES || body.part_no < 1) fail(400, "invalid_part");
    try {
      auto tx = db.begin();
      // The flaw: the row is read without a lock, so two parts at once add to the same old sum.
      auto row = tx.query_one("SELECT metres, finished FROM runs WHERE run_id = $1", run_id);
      if (!row) fail(404, "not_found");
      if (row->get<bool>("finished")) fail(409, "finished");
      // Why RETURNING: only a part that is new adds its metres.
      auto added = tx.query_one("INSERT INTO parts (run_id, part_no, metres) VALUES ($1, $2, $3) "
                                "ON CONFLICT (run_id, part_no) DO NOTHING RETURNING part_no",
                                run_id, body.part_no, body.metres);
      if (added) {
        tx.exec("UPDATE runs SET metres = $1 WHERE run_id = $2", row->get<long long>("metres") + body.metres, run_id);
      }
      tx.commit();
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"part_no", body.part_no}};
  });

  // Why: closes the run when no part is missing; 200, 404 or 409.
  app.post("/runs/{run_id}/finish", [](std::string run_id, Finish body) -> Json {
    try {
      auto tx = db.begin();
      auto row = hold(tx, run_id);
      if (!row.get<bool>("finished")) {
        auto there = tx.query_one("SELECT COUNT(*) FROM parts WHERE run_id = $1 AND part_no BETWEEN 1 AND $2",
                                  run_id, body.part_count)->get<long long>(0);
        if (there < body.part_count) fail(409, "parts_missing");
        tx.exec("UPDATE runs SET finished = TRUE WHERE run_id = $1", run_id);
      }
      tx.commit();
      return {{"metres", row["metres"]}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });

  // Why one read: the distance and the finished mark are seen at the same moment.
  app.get("/runs/{run_id}", [](std::string run_id) -> Json {
    try {
      auto row = db.query_one("SELECT metres, finished FROM runs WHERE run_id = $1", run_id);
      if (!row) fail(404, "not_found");
      return {{"metres", row->get<long long>("metres")}, {"finished", row->get<bool>("finished")}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });
}
