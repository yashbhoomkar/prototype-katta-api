// lock_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (wrong): A right password also frees the address.
#include <algorithm>
#include <cmath>
#include <sstream>

#include "katta.h"
using namespace katta;

// Why these: the limits the problem sets.
constexpr int ACCOUNT_TRIES = 5;
constexpr int ACCOUNT_LOCK_S = 900;
constexpr std::size_t ADDRESS_TRIES = 20;
constexpr int HOUR_S = 3600;
Sql db("lock_db");

// Why a struct: the body is declared here; the front door has already checked its types.
struct Attempt {
  std::string account;
  std::string address;
  bool ok;
  static auto fields() {
    return std::tuple(field("account", &Attempt::account), field("address", &Attempt::address),
                      field("ok", &Attempt::ok));
  }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// Four numbers of 0 to 255 with dots between. Why by hand: stoi would also take signs and blanks.
bool good_address(const std::string& text) {
  int parts = 0, digits = 0, value = 0;
  for (char c : text + ".") {
    if (c >= '0' && c <= '9' && digits < 3) {
      value = value * 10 + (c - '0');
      ++digits;
    } else if (c == '.' && digits > 0 && value <= 255) {
      ++parts;
      digits = value = 0;
    } else {
      return false;
    }
  }
  return parts == 4;
}

// The reply. Why rounded up: 0 must mean that there is no lock.
Json answer(const std::string& account, bool ok, double now, double until) {
  long long wait = std::max(0LL, static_cast<long long>(std::ceil(until - now)));
  return {{"account", account}, {"allowed", ok && wait == 0}, {"wait_seconds", wait}};
}

// Why the account is always locked before the address: two requests can then never wait for each other.
Json handle(const Attempt& body, double now) {
  auto tx = db.begin();
  tx.exec("INSERT INTO accounts (account, wrong, locked_until) VALUES ($1, 0, 0) ON CONFLICT (account) DO NOTHING",
          body.account);
  auto account = tx.query_one("SELECT wrong, locked_until FROM accounts WHERE account = $1 FOR UPDATE", body.account);
  int wrong = account->get<int>("wrong");
  double locked = account->get<double>("locked_until");
  tx.exec("INSERT INTO addresses (address, times, blocked_until) VALUES ($1, '', 0) ON CONFLICT (address) DO NOTHING",
          body.address);
  auto address = tx.query_one("SELECT times, blocked_until FROM addresses WHERE address = $1 FOR UPDATE",
                              body.address);
  std::string times = address->get<std::string>("times");
  double blocked = address->get<double>("blocked_until");
  if (std::max(locked, blocked) > now) {
    tx.commit();
    return answer(body.account, false, now, std::max(locked, blocked));
  }
  if (body.ok) {
    if (wrong) tx.exec("UPDATE accounts SET wrong = 0 WHERE account = $1", body.account);
    // The flaw: the wrong tries of the address are forgotten, so one known password resets them.
    tx.exec("UPDATE addresses SET times = '' WHERE address = $1", body.address);
    tx.commit();
    return answer(body.account, true, now, 0);
  }
  ++wrong;
  if (wrong >= ACCOUNT_TRIES) {
    wrong = 0;
    locked = now + ACCOUNT_LOCK_S;
  }
  // The wrong tries of the last hour, and this one.
  std::vector<std::string> recent;
  std::istringstream words(times);
  for (std::string word; words >> word;)
    if (now - std::stod(word) < HOUR_S) recent.push_back(word);
  recent.push_back(std::to_string(now));
  if (recent.size() >= ADDRESS_TRIES) {
    recent.clear();
    blocked = now + HOUR_S;
  }
  std::string joined;
  for (const std::string& word : recent) joined += (joined.empty() ? "" : " ") + word;
  tx.exec("UPDATE accounts SET wrong = $1, locked_until = $2 WHERE account = $3", wrong, locked, body.account);
  tx.exec("UPDATE addresses SET times = $1, blocked_until = $2 WHERE address = $3", joined, blocked, body.address);
  tx.commit();
  return answer(body.account, false, now, std::max(locked, blocked));
}

// False if the account is unknown. Why one update: it is one step for the database.
bool open_lock(const std::string& account) {
  return db.exec("UPDATE accounts SET wrong = 0, locked_until = 0 WHERE account = $1", account) > 0;
}

void setup(Router& app) {
  // Why the address is checked first: a bad one must count nothing.
  app.post("/attempts", [](Attempt body) -> Json {
    if (!good_address(body.address)) fail(400, "invalid_address");
    try {
      return handle(body, now_ms() / 1000.0);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });

  // Why only the account: a block on an address is about another computer's tries.
  app.del("/accounts/{account}/lock", [](std::string account) -> Json {
    bool found = false;
    try {
      found = open_lock(account);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    if (!found) fail(404, "not_found");
    return {{"unlocked", true}};
  });
}
