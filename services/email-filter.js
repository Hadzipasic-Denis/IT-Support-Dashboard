const AUTOMATED_SENDER = /^(no-?reply|mailer-daemon)@/i;
const BULK_PRECEDENCE = ["bulk", "list", "junk"];

const isAutomatedEmail = (email) => {
  const autoSubmitted = String(email.autoSubmitted ?? "").toLowerCase();

  if (autoSubmitted !== "" && autoSubmitted !== "no") {
    return true;
  }

  const precedence = String(email.precedence ?? "").toLowerCase();

  if (BULK_PRECEDENCE.includes(precedence)) {
    return true;
  }

  if (AUTOMATED_SENDER.test(email.fromEmail ?? "")) {
    return true;
  }
  return false;
};

module.exports = { isAutomatedEmail };
