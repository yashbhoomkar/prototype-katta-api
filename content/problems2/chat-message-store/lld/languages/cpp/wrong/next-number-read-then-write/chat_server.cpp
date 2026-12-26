// chat_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (wrong): a message gets the number after the last one of its chat; two sends at once get one number.
#include <ranges>

#include "katta.h"
using namespace katta;

Kv table("messages");
// Why 20: an open shows the latest 20 messages of a chat.
constexpr int LATEST = 20;
// The 64 letters of base64 that are safe in an address.
constexpr std::string_view LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

// Why a struct: the body is declared with its fields; the front door has already checked their types.
struct Send {
  std::string sender_id;
  std::string body;
  std::string client_msg_id;
  static auto fields() {
    return std::tuple(field("sender_id", &Send::sender_id), field("body", &Send::body),
                      field("client_msg_id", &Send::client_msg_id));
  }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// Why written here: C++ has no base64 of its own. Every 6 bits become one letter.
std::string encode(const std::string& text) {
  std::string out;
  unsigned bits = 0;
  int count = 0;
  for (unsigned char c : text) {
    bits = (bits << 8) | c;
    for (count += 8; count >= 6; count -= 6) out += LETTERS[(bits >> (count - 6)) & 63];
  }
  if (count > 0) out += LETTERS[(bits << (6 - count)) & 63];
  while (out.size() % 4 != 0) out += '=';
  return out;
}

// The text behind a base64 text, or nothing if it holds another letter.
std::optional<std::string> decode(const std::string& text) {
  std::string out;
  unsigned bits = 0;
  int count = 0;
  for (char c : text) {
    if (c == '=') break;
    auto value = LETTERS.find(c);
    if (value == std::string_view::npos) return std::nullopt;
    bits = (bits << 6) | static_cast<unsigned>(value);
    count += 6;
    if (count >= 8) {
      count -= 8;
      out += static_cast<char>((bits >> count) & 255);
    }
  }
  return out;
}

// Why made from the key: a lookup reads the message with no second table.
std::string id_of(const std::string& chat_id, const std::string& sort_key) {
  return encode(Json::array({chat_id, sort_key}).dump());
}

// The key behind a message id, or nothing. Why nothing: an id that was never made is just not found.
std::optional<std::pair<std::string, std::string>> key_of(const std::string& message_id) {
  auto text = decode(message_id);
  if (!text) return std::nullopt;
  try {
    auto parts = Json::parse(*text).get<std::vector<std::string>>();
    if (parts.size() != 2 || !parts[1].starts_with("msg#")) return std::nullopt;
    return std::pair(parts[0], parts[1]);
  } catch (const JsonError&) {
    return std::nullopt;
  }
}

// Why its own function: a table that cannot be reached gives 503, and a message must not read as missing.
std::optional<Json> read(const std::string& chat_id, const std::string& sort_key) {
  try {
    return table.get({{"chat_id", chat_id}, {"sk", sort_key}}, {.consistent = true});
  } catch (const KvError&) {
    fail(503, "unavailable");
  }
}

// Why its own function: a write that did not happen is 503; only a refused condition is for the caller to see.
bool write(const Json& item, const std::string& condition = "") {
  try {
    table.put(item, {.condition = condition});
    return true;
  } catch (const ConditionFailed&) {
    return false;
  } catch (const KvError&) {
    fail(503, "unavailable");
  }
}

// Why one shape: the send, the chat and the lookup show the same five fields.
Json view(const std::string& chat_id, const std::string& sort_key, const Json& item) {
  return {{"message_id", id_of(chat_id, sort_key)}, {"chat_id", chat_id}, {"sender_id", item.at("sender_id")},
          {"body", item.at("body")}, {"sent_at", item.at("sent_ms").get<long long>() / 1000.0}};
}

// The newest messages of a chat, the newest first.
std::vector<Json> newest(const std::string& chat_id, int count) {
  try {
    // Why backwards with a limit: it reads so many items of one partition, however long the chat is.
    return table.query("chat_id = :chat AND begins_with(sk, :msg)",
                       {.values = {{":chat", chat_id}, {":msg", "msg#"}}, .limit = count, .forward = false,
                        .consistent = true})
        .items;
  } catch (const KvError&) {
    fail(503, "unavailable");
  }
}

void setup(Router& app) {
  // Why: a person sends a message; a retry gets the first one back.
  app.post("/chats/{chat_id}/messages", [](std::string chat_id, Send message) -> Json {
    auto sent_ms = now_ms();
    // The flaw: another send can take the same number between this read and the write.
    auto last = newest(chat_id, 1);
    long long number = last.empty() ? 1 : std::stoll(last[0].at("sk").get<std::string>().substr(4)) + 1;
    auto digits = std::to_string(number);
    auto message_sk = "msg#" + std::string(10 - digits.size(), '0') + digits;
    auto send_sk = "send#" + Json::array({message.sender_id, message.client_msg_id}).dump();
    Json mark = {{"chat_id", chat_id}, {"sk", send_sk}, {"message_sk", message_sk},
                 {"sender_id", message.sender_id}, {"body", message.body}, {"sent_ms", sent_ms}};
    // Why a condition: the first put of a mark wins, so a retry, even at the same moment, uses the first message.
    if (!write(mark, "attribute_not_exists(chat_id)")) mark = read(chat_id, send_sk).value();
    auto kept_sk = mark.at("message_sk").get<std::string>();
    // Why written again on a retry: a first try may have stopped between the two writes; the same item twice is one.
    write({{"chat_id", chat_id}, {"sk", kept_sk}, {"sender_id", mark.at("sender_id")}, {"body", mark.at("body")},
           {"sent_ms", mark.at("sent_ms")}});
    return view(chat_id, kept_sk, mark);
  });

  // Why: opening a chat reads its latest messages.
  app.get("/chats/{chat_id}/messages", [](std::string chat_id) -> Json {
    auto items = newest(chat_id, LATEST);
    Json messages = Json::array();
    for (const auto& item : items | std::views::reverse) {
      messages.push_back(view(chat_id, item.at("sk").get<std::string>(), item));
    }
    return {{"chat_id", chat_id}, {"messages", messages}};
  });

  // Why: a message id opens the message; 200 or 404.
  app.get("/messages/{message_id}", [](std::string message_id) -> Json {
    auto key = key_of(message_id);
    std::optional<Json> item;
    if (key) item = read(key->first, key->second);
    if (!item) fail(404, "not_found");
    return view(key->first, key->second, *item);
  });
}
