// mail_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (correct): SQL; a row for each word of each mail, changed with the mail in one transaction.
#include <chrono>
#include <set>

#include "katta.h"
using namespace katta;

Sql db("mail_db");
// Why 50: the page size of the problem.
constexpr std::size_t PAGE = 50;

// Why a struct: the body is declared here; the front door has already checked its types.
struct Mail {
  std::string owner;
  std::string text;
  std::string sent_on;
  static auto fields() {
    return std::tuple(field("owner", &Mail::owner), field("text", &Mail::text), field("sent_on", &Mail::sent_on));
  }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// Why the form too: other ISO spellings are not the described one.
bool is_day(const std::string& text) {
  if (text.size() != 10 || text[4] != '-' || text[7] != '-') return false;
  for (int i : {0, 1, 2, 3, 5, 6, 8, 9})
    if (text[i] < '0' || text[i] > '9') return false;
  int year = std::stoi(text.substr(0, 4));
  std::chrono::year_month_day date{std::chrono::year{year},
                                   std::chrono::month(std::stoi(text.substr(5, 2))),
                                   std::chrono::day(std::stoi(text.substr(8, 2)))};
  return year >= 1 && date.ok();
}

// The words of a text, each once, small letters. Why a set: it is sorted, so every writer takes rows in one order.
// Why bytes above 127 count as letters: a letter outside English is several of them and must stay in its word.
std::vector<std::string> words_of(const std::string& text) {
  std::set<std::string> words;
  std::string word;
  for (unsigned char c : text + " ") {
    if (std::isalnum(c) || c >= 128) {
      word += static_cast<char>(std::tolower(c));
    } else if (!word.empty()) {
      words.insert(word);
      word.clear();
    }
  }
  return {words.begin(), words.end()};
}

// The mail the page before ended with.
struct Place {
  std::string day;
  std::string mail_id;
};

// The mail the page before ended with, or nothing for the first page. Why hex: the id may hold any sign.
std::optional<Place> place_of(const std::string& after) {
  std::size_t dot = after.find('.');
  Place place{after.substr(0, dot), ""};
  std::string rest = dot == std::string::npos ? "" : after.substr(dot + 1);
  if (!is_day(place.day) || rest.size() % 2 || rest.find_first_not_of("0123456789abcdefABCDEF") != std::string::npos)
    return std::nullopt;
  for (std::size_t i = 0; i < rest.size(); i += 2)
    place.mail_id += static_cast<char>(std::stoi(rest.substr(i, 2), nullptr, 16));
  return place;
}

// Why: a mail id as hex, two signs for each byte.
std::string hex(const std::string& text) {
  std::string out;
  for (unsigned char c : text) {
    out += "0123456789abcdef"[c / 16];
    out += "0123456789abcdef"[c % 16];
  }
  return out;
}

// Takes all words of a mail out of the search. Why `run`: it is the database itself or an open transaction.
void clear(const SqlRunner& run, const std::string& mail_id) {
  run.exec("DELETE FROM words WHERE mail_id = $1", mail_id);
}

// Why the mail's row is written first: it locks the mail, so two changes of it take turns.
void save(const std::string& mail_id, const Mail& body) {
  auto tx = db.begin();
  tx.exec("INSERT INTO mails (mail_id, owner, body, sent_on, gone) VALUES ($1, $2, $3, $4, FALSE) "
          "ON CONFLICT (mail_id) DO UPDATE SET owner = EXCLUDED.owner, body = EXCLUDED.body, "
          "sent_on = EXCLUDED.sent_on, gone = FALSE", mail_id, body.owner, body.text, body.sent_on);
  clear(tx, mail_id);
  std::vector<std::string> words = words_of(body.text);
  if (!words.empty()) {
    // Why one statement: a long mail has hundreds of words.
    std::string places;
    std::vector<Json> values;
    for (const std::string& word : words) {
      std::size_t at = values.size();
      places += (at ? ", ($" : "($") + std::to_string(at + 1) + ", $" + std::to_string(at + 2) + ", $" +
                std::to_string(at + 3) + ", $" + std::to_string(at + 4) + ")";
      values.insert(values.end(), {body.owner, word, body.sent_on, mail_id});
    }
    tx.exec("INSERT INTO words (owner, word, sent_on, mail_id) VALUES " + places, values);
  }
  tx.commit();
}

// Why the row stays, marked: a change that waits for it must find it.
void remove_mail(const std::string& mail_id) {
  auto tx = db.begin();
  tx.exec("UPDATE mails SET gone = TRUE WHERE mail_id = $1", mail_id);
  clear(tx, mail_id);
  tx.commit();
}

// The matching mails, newest first. Why HAVING: a mail matches when it has a row for every word.
std::vector<Row> find(const std::string& owner, const std::vector<std::string>& words, const std::string& first,
                      const std::string& last, const std::optional<Place>& after, std::size_t most) {
  std::vector<Json> values = {owner};
  // Why: adds a value and gives its place in the statement.
  auto put = [&](Json value) {
    values.push_back(std::move(value));
    return "$" + std::to_string(values.size());
  };
  std::string marks;
  for (const std::string& word : words) marks += (marks.empty() ? "" : ", ") + put(word);
  std::string sql_text = "SELECT sent_on, mail_id FROM words WHERE owner = $1 AND word IN (" + marks + ")";
  sql_text += " AND sent_on BETWEEN " + put(first);
  sql_text += " AND " + put(last);
  if (after) {
    sql_text += " AND (sent_on < " + put(after->day);
    sql_text += " OR (sent_on = " + put(after->day);
    sql_text += " AND mail_id < " + put(after->mail_id) + "))";
  }
  sql_text += " GROUP BY sent_on, mail_id HAVING COUNT(*) = " + put(words.size());
  sql_text += " ORDER BY sent_on DESC, mail_id DESC LIMIT " + put(most);
  return db.query(sql_text, values);
}

void setup(Router& app) {
  // Why the day is checked first: nothing is saved for a mail that is refused.
  app.put("/mails/{mail_id}", [](std::string mail_id, Mail body) -> Json {
    if (!is_day(body.sent_on)) fail(400, "invalid_day");
    try {
      save(mail_id, body);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"mail_id", mail_id}};
  });

  // Why no error for an unknown id: a repeat of a delete gives the same answer.
  app.del("/mails/{mail_id}", [](std::string mail_id) -> Json {
    try {
      remove_mail(mail_id);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"deleted", true}};
  });

  // Why plain Json: "from" is read by its name, and "after" may be left out.
  app.post("/search", [](Json body) -> Json {
    std::string joined;
    for (const Json& part : body.at("words")) joined += part.get<std::string>() + " ";
    std::vector<std::string> words = words_of(joined);
    if (words.empty()) fail(400, "no_words");
    std::string first = body.value("from", ""), last = body.value("to", "");
    if (!is_day(first) || !is_day(last)) fail(400, "invalid_day");
    std::vector<Row> rows;
    try {
      // Why one more than a page: it says whether there is a next page.
      rows = find(body.at("owner").get<std::string>(), words, first, last, place_of(body.value("after", "")),
                  PAGE + 1);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    Json mail_ids = Json::array();
    for (std::size_t i = 0; i < rows.size() && i < PAGE; ++i) mail_ids.push_back(rows[i]["mail_id"]);
    std::string next = "end";
    if (rows.size() > PAGE) {
      const Row& end = rows[PAGE - 1];
      next = end.get<std::string>("sent_on") + "." + hex(end.get<std::string>("mail_id"));
    }
    return {{"mail_ids", mail_ids}, {"next", next}};
  });
}
