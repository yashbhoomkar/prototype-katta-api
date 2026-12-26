// renewals.h -- what the server and the worker share: the days of a membership, its queries and its rules.
// No HTTP here.
#pragma once

#include <algorithm>
#include <chrono>
#include <cstdio>

#include "katta.h"
using namespace katta;

using Day = std::chrono::year_month_day;

// Why a latest day: the month after December 9999 does not exist.
inline const Day LAST_DAY{std::chrono::year{2100}, std::chrono::December, std::chrono::day{31}};
// Why 1000: one statement then holds its rows for a few milliseconds only, and looks at a membership are not held up.
inline constexpr int BATCH = 1000;

// Why made from the customer: one customer then has one membership, whichever server takes the join.
inline std::string member_id_of(const std::string& customer_id) {
  std::string out = "m-";
  for (unsigned char c : customer_id) {
    out += "0123456789abcdef"[c / 16];
    out += "0123456789abcdef"[c % 16];
  }
  return out;
}

// The date, if the text is one. Why the form too: other ISO spellings are not the described one.
inline std::optional<Day> as_day(const std::string& text) {
  if (text.size() != 10 || text[4] != '-' || text[7] != '-') return std::nullopt;
  for (int i : {0, 1, 2, 3, 5, 6, 8, 9})
    if (text[i] < '0' || text[i] > '9') return std::nullopt;
  Day day{std::chrono::year{std::stoi(text.substr(0, 4))},
          std::chrono::month(std::stoi(text.substr(5, 2))), std::chrono::day(std::stoi(text.substr(8, 2)))};
  if (!day.ok() || static_cast<int>(day.year()) < 1 || day > LAST_DAY) return std::nullopt;
  return day;
}

// The day as YYYY-MM-DD.
inline std::string iso(const Day& day) {
  char text[16];
  std::snprintf(text, sizeof text, "%04d-%02u-%02u", static_cast<int>(day.year()),
                static_cast<unsigned>(day.month()), static_cast<unsigned>(day.day()));
  return text;
}

// Why the anchor: a member who started on the 31st pays on the last day of short months and on the 31st again.
inline Day month_after(const Day& day, int anchor) {
  std::chrono::year_month next = std::chrono::year_month{day.year(), day.month()} + std::chrono::months{1};
  Day last = next / std::chrono::last;
  return next / std::chrono::day(std::min(anchor, static_cast<int>(static_cast<unsigned>(last.day()))));
}

// The start days of the members who can be due on `day`. Why more than one on a month's last day: 31 is paid on
// the 28th of February.
inline std::vector<int> anchors(const Day& day) {
  int number = static_cast<int>(static_cast<unsigned>(day.day()));
  if (day != Day{day.year() / day.month() / std::chrono::last}) return {number};
  std::vector<int> out;
  for (int anchor = number; anchor < 32; ++anchor) out.push_back(anchor);
  return out;
}

// What is stored about a member.
struct Member {
  bool cancelled;
  std::string paid_until;
};

// Why a class: it alone talks to the database, so every query is in one place.
class MemberStore {
 public:
  // Why passed in: each part makes its own client; the store only uses it.
  explicit MemberStore(Sql& db) : db_(db) {}

  // False if the customer is a member already. Why the key decides: it lets one insert through.
  bool add(const std::string& member_id, const std::string& paid, int anchor) {
    return db_.exec("INSERT INTO members (member_id, paid_until, anchor, cancelled) VALUES ($1, $2, $3, 0) "
                    "ON CONFLICT (member_id) DO NOTHING", member_id, paid, anchor) == 1;
  }

  // Why kept: a cancelled member has ended once a run has passed the last paid day.
  void save_run(const std::string& day) {
    db_.exec("INSERT INTO runs (day) VALUES ($1) ON CONFLICT (day) DO NOTHING", day);
  }

  // The paid_until the member keeps, if there is one. Why one update: a renewal of the same row waits for it.
  std::optional<std::string> stop(const std::string& member_id) {
    auto row = db_.query_one("UPDATE members SET cancelled = 1 WHERE member_id = $1 RETURNING paid_until", member_id);
    if (!row) return std::nullopt;
    return row->get<std::string>("paid_until");
  }

  // The member, if there is one.
  std::optional<Member> find(const std::string& member_id) {
    auto row = db_.query_one("SELECT cancelled, paid_until FROM members WHERE member_id = $1", member_id);
    if (!row) return std::nullopt;
    return Member{row->get<int>("cancelled") == 1, row->get<std::string>("paid_until")};
  }

  // The latest day that was run, or an empty text, which is before every day.
  std::string last_run() {
    auto row = db_.query_one("SELECT day FROM runs ORDER BY day DESC LIMIT 1");
    return row ? row->get<std::string>("day") : "";
  }

  // The flaw: <= also renews members who were due on an earlier day.
  // How many rows were renewed. Why the day is checked again in the UPDATE: a row renewed or cancelled
  // meanwhile is left alone.
  int renew_some(const std::string& day, int anchor, const std::string& next_day, int limit) {
    return db_.exec("UPDATE members SET paid_until = $1 WHERE member_id IN (SELECT member_id FROM members "
                    "WHERE paid_until <= $2 AND anchor = $3 AND cancelled = 0 LIMIT $4) "
                    "AND paid_until <= $5 AND cancelled = 0", next_day, day, anchor, limit, day);
  }

 private:
  Sql& db_;
};

// Why a class: looking at a member and renewing a day are rules that join several steps of the store.
class Memberships {
 public:
  // Why passed in: the rules use the store and never the database itself.
  explicit Memberships(MemberStore& store) : store_(store) {}

  // Whether the member is active, and until when it is paid. Why the last run is read only for cancelled members:
  // the others are active anyway.
  std::optional<std::pair<bool, std::string>> look(const std::string& member_id) {
    auto member = store_.find(member_id);
    if (!member) return std::nullopt;
    bool active = !(member->cancelled && store_.last_run() >= member->paid_until);
    return std::pair{active, member->paid_until};
  }

  // Why batches until none is left: every due row is moved, a few at a time.
  void renew(const Day& day) {
    for (int anchor : anchors(day)) {
      std::string next_day = iso(month_after(day, anchor));
      while (store_.renew_some(iso(day), anchor, next_day, BATCH)) {
      }
    }
  }

 private:
  MemberStore& store_;
};
