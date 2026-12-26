// thread_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (correct): SQL; each comment stores its path from the top, and the thread is one query ordered by it.
#include "katta.h"
using namespace katta;

Sql db("thread_db");
// Why 8: the deepest level of the problem.
constexpr int MAX_LEVEL = 8;

// Why a struct: the body is declared with its fields; the front door has already checked their types.
struct Comment {
  std::string comment_key;
  std::optional<std::string> parent_id;
  std::string text;
  static auto fields() {
    return std::tuple(field("comment_key", &Comment::comment_key), field("parent_id", &Comment::parent_id),
                      field("text", &Comment::text));
  }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// The comment_id a key already made, or nothing.
std::optional<std::string> found(const SqlRunner& run, const std::string& post_id, const std::string& comment_key) {
  auto row = run.query_one("SELECT comment_id FROM comments WHERE post_id = $1 AND comment_key = $2",
                           post_id, comment_key);
  if (!row) return std::nullopt;
  return row->get<std::string>("comment_id");
}

// Why one transaction: nobody may see the row before its id and path are filled in.
std::string save(const std::string& post_id, const Comment& body, const std::string& above, int level) {
  auto tx = db.begin();
  auto row = tx.query_one("INSERT INTO comments (post_id, comment_key, parent_id, path, level, body) "
                          "VALUES ($1, $2, $3, '', $4, $5) ON CONFLICT (post_id, comment_key) DO NOTHING RETURNING seq",
                          post_id, body.comment_key, body.parent_id, level, body.text);
  if (!row) {
    auto old = found(tx, post_id, body.comment_key).value();
    tx.commit();
    return old;
  }
  auto seq = row->get<long long>("seq");
  auto number = std::to_string(seq);
  auto comment_id = "c" + number;
  // Why 12 digits: numbers of one width sort as text in the order of their value.
  tx.exec("UPDATE comments SET comment_id = $1, path = $2 WHERE seq = $3",
          comment_id, above + std::string(12 - number.size(), '0') + number + "/", seq);
  tx.commit();
  return comment_id;
}

void setup(Router& app) {
  // Why the key first: a repeat must answer as before, whatever happened to the parent since.
  app.post("/posts/{post_id}/comments", 201, [](std::string post_id, Comment body) -> Json {
    try {
      auto comment_id = found(db, post_id, body.comment_key);
      if (!comment_id) {
        std::string above;
        int level = 1;
        if (body.parent_id) {
          auto row = db.query_one("SELECT path, level FROM comments WHERE comment_id = $1 AND post_id = $2",
                                  *body.parent_id, post_id);
          if (!row) fail(404, "parent_not_found");
          above = row->get<std::string>("path");
          level = row->get<int>("level") + 1;
        }
        if (level > MAX_LEVEL) fail(400, "too_deep");
        comment_id = save(post_id, body, above, level);
      }
      return {{"comment_id", *comment_id}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });

  // Why only the text is emptied: the answers stay under this comment.
  app.del("/comments/{comment_id}", [](std::string comment_id) -> Json {
    try {
      if (!db.exec("UPDATE comments SET body = '' WHERE comment_id = $1", comment_id)) fail(404, "not_found");
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"deleted", true}};
  });

  // Why one query: the paths already are in thread order.
  app.get("/posts/{post_id}/comments", [](std::string post_id) -> Json {
    Json comments = Json::array();
    try {
      for (const auto& row :
           db.query("SELECT comment_id, parent_id, body FROM comments WHERE post_id = $1 ORDER BY path", post_id)) {
        Json item = {{"comment_id", row["comment_id"]}, {"text", row["body"]}};
        if (!row["parent_id"].is_null()) item["parent_id"] = row["parent_id"];
        comments.push_back(item);
      }
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"comments", comments}};
  });
}
