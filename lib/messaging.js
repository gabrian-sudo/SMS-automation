// Compliance footer appended once — to the first message ever sent to a given
// (clientId, phone) pair. Standard TCPA-compliant disclosure language; the
// other half of compliance (honoring inbound STOP/HELP replies) still needs
// an inbound Twilio webhook — see README "What's next".
const OPT_IN_DISCLOSURE = ' Msg & data rates may apply. Reply STOP to unsubscribe, HELP for help.';

function renderTemplate(template, vars = {}) {
  return template.replace(/{{\s*(\w+)\s*}}/g, (match, key) => (vars[key] ?? match));
}

function buildMessageBody(template, vars, includeDisclosure) {
  const rendered = renderTemplate(template, vars);
  return includeDisclosure ? `${rendered}${OPT_IN_DISCLOSURE}` : rendered;
}

module.exports = { OPT_IN_DISCLOSURE, renderTemplate, buildMessageBody };
