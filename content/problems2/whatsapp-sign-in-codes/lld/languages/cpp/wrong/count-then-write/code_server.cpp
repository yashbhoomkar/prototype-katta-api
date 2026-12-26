// code_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (wrong): Counts the codes first and writes later.
#include <cstdio>
#include <random>

#include "katta.h"
using namespace katta;

Sql db("code_db");
// Why: the limits the problem sets.
constexpr int MAX_CODES = 3;
constexpr int WINDOW_S = 600;
constexpr int LIFE_S = 300;
constexpr int MAX_TRIES = 5;
// Why 16 bytes: a request_id that can be guessed would let a stranger use up the tries.
constexpr int ID_BYTES = 16;

// Why structs: the bodies are declared here; the front door has already checked their types.
struct Ask {
  std::string phone;
  static auto fields() { return std::tuple(field("phone", &Ask::phone)); }
};

struct Typed {
  std::string code;
  static auto fields() { return std::tuple(field("code", &Typed::code)); }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// 8 to 15 digits.
bool good_phone(const std::string& phone) {
  return phone.size() >= 8 && phone.size() <= 15 && phone.find_first_not_of("0123456789") == std::string::npos;
}

// Six digits. Why random_device: a code from a plain random generator could be guessed from earlier codes.
std::string new_code() {
  std::random_device device;
  char text[7];
  std::snprintf(text, sizeof text, "%06d", std::uniform_int_distribution<int>(0, 999999)(device));
  return text;
}

// The world's clock in seconds.
double now_s() { return now_ms() / 1000.0; }

// True if the phone may get one more code. Why one transaction: the lock holds until the code is written.
bool save(const std::string& phone, const std::string& request_id, const std::string& code) {
  auto tx = db.begin();
  // Why an insert first: a lock needs a row, and a new phone has none.
  tx.exec("INSERT INTO phones (phone) VALUES ($1) ON CONFLICT (phone) DO NOTHING", phone);
  // The flaw: no lock, so asks at once all count the same codes and all send one more.
  tx.query("SELECT phone FROM phones WHERE phone = $1", phone);
  double now = now_s();
  auto sent = tx.query_one("SELECT COUNT(*) FROM codes WHERE phone = $1 AND sent_at > $2", phone, now - WINDOW_S);
  if (sent->get<long long>(0) >= MAX_CODES) {
    tx.commit();
    return false;
  }
  tx.exec("INSERT INTO codes (request_id, phone, code, sent_at, tries, used) VALUES ($1, $2, $3, $4, 0, FALSE)",
          request_id, phone, code, now);
  tx.commit();
  return true;
}

void setup(Router& app) {
  // Why 429 and no text: every text costs money.
  app.post("/codes", 201, [](Ask body) -> Json {
    if (!good_phone(body.phone)) fail(400, "invalid_phone");
    std::string request_id = random_id(ID_BYTES), code = new_code();
    bool saved = false;
    try {
      saved = save(body.phone, request_id, code);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    if (!saved) fail(429, "too_many");
    return {{"request_id", request_id}, {"wait_seconds", 30}};
  });

  // Why the conditions in the updates: two checks at once are decided by the database, one after the other.
  app.post("/codes/{request_id}/check", [](std::string request_id, Typed body) -> Json {
    const std::string live = "request_id = $1 AND used = FALSE AND tries < $2 AND sent_at > $3";
    bool wrong = false, known = false;
    try {
      double oldest = now_s() - LIFE_S;
      if (db.exec("UPDATE codes SET used = TRUE WHERE " + live + " AND code = $4",
                  request_id, MAX_TRIES, oldest, body.code))
        return {{"signed_in", true}};
      wrong = db.exec("UPDATE codes SET tries = tries + 1 WHERE " + live + " AND code <> $4",
                      request_id, MAX_TRIES, oldest, body.code) > 0;
      known = wrong || db.query_one("SELECT 1 FROM codes WHERE request_id = $1", request_id).has_value();
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    if (wrong) fail(403, "wrong_code");
    if (!known) fail(404, "not_found");
    fail(410, "ended");
  });

  // Why by seq: oldest first, in the order the database took them.
  app.get("/sms/{phone}", [](std::string phone) -> Json {
    std::vector<Row> rows;
    try {
      rows = db.query("SELECT request_id, code FROM codes WHERE phone = $1 AND sent_at > $2 ORDER BY seq",
                      phone, now_s() - WINDOW_S);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    Json texts = Json::array();
    for (const Row& row : rows) texts.push_back({{"request_id", row["request_id"]}, {"code", row["code"]}});
    return {{"code", rows.empty() ? Json("") : rows.back()["code"]}, {"texts", texts}};
  });
}
