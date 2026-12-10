const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { isAutomatedEmail } = require("../services/email-filter.js");

const person = { fromEmail: "anna@example.com" };

describe("isAutomatedEmail", () => {
  test("lets a normal email through", () => {
    assert.equal(isAutomatedEmail(person), false);
  });

  test("skips an auto-reply", () => {
    assert.equal(
      isAutomatedEmail({ ...person, autoSubmitted: "auto-replied" }),
      true,
    );
  });

  test("skips an auto-generated email regardless of case", () => {
    assert.equal(
      isAutomatedEmail({ ...person, autoSubmitted: "Auto-Generated" }),
      true,
    );
  });

  test("lets an email marked as not automated through", () => {
    assert.equal(isAutomatedEmail({ ...person, autoSubmitted: "no" }), false);
  });

  test("skips bulk mail", () => {
    assert.equal(isAutomatedEmail({ ...person, precedence: "bulk" }), true);
  });

  test("skips mailing list mail", () => {
    assert.equal(isAutomatedEmail({ ...person, precedence: "LIST" }), true);
  });

  test("skips a no-reply sender", () => {
    assert.equal(
      isAutomatedEmail({ fromEmail: "no-reply@accounts.google.com" }),
      true,
    );
  });

  test("skips a noreply sender without hyphen, regardless of case", () => {
    assert.equal(isAutomatedEmail({ fromEmail: "NoReply@example.com" }), true);
  });

  test("skips a bounce from the mailer daemon", () => {
    assert.equal(
      isAutomatedEmail({ fromEmail: "mailer-daemon@googlemail.com" }),
      true,
    );
  });

  test("lets a sender that only contains the word reply through", () => {
    assert.equal(isAutomatedEmail({ fromEmail: "reply@example.com" }), false);
  });

  test("does not crash when the sender is missing", () => {
    assert.equal(isAutomatedEmail({}), false);
  });
});
