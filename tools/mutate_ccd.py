"""Weaken one check at a time in the Concordium guard and its registry reader,
rebuild the wasm, and confirm a test notices.

Usage: python3 -I tools/mutate_ccd.py <repo> <clean wrapper> <backup dir> [name filter]
Each mutant is (name, file, old, new) or (name, file, old, new, nth) to pick
the nth occurrence (from 0) of a pattern that appears more than once.
"""
import pathlib, subprocess, sys

repo = pathlib.Path(sys.argv[1]); clean = str(pathlib.Path(sys.argv[2]).resolve())
backups = pathlib.Path(sys.argv[3]); backups.mkdir(parents=True, exist_ok=True)
only = sys.argv[4] if len(sys.argv) > 4 else ""
G = "concordium/guard/src/lib.rs"
RV = "concordium/registry-view/src/lib.rs"
RUN = [clean, "scripts/ccd-test.sh", "--offline", "--locked"]

MUTANTS = [
    # 19 Nov: the agent's call
    ("caller is the agent", G, "if ctx.sender() != Address::Account(host.state().agent) {", "if false {"),
    ("zero amount", G, "if p.amount == Amount::zero() {", "if false {", 0),
    ("expiry at now", G, "if p.expires_at <= now {", "if p.expires_at < now {"),
    ("expiry 7 days inclusive", G, "> MAX_EXPIRY_MS {", ">= MAX_EXPIRY_MS {"),
    ("request ids advance", G, "state.next_request_id = request_id.checked_add(1).ok_or(Error::Overflow)?;", ""),
    ("paused refuses", G, "    if state.paused {\n        return refuse(", "    if false {\n        return refuse("),
    ("per-payment max", G, "if payload.amount > state.policy.per_payment_max {", "if payload.amount >= state.policy.per_payment_max {"),
    ("agent pays itself", G, "} else if payload.pay_to.is_alias(&state.agent) {", "} else if false {"),
    ("approval threshold", G, "if payload.amount > policy.approval_above {", "if payload.amount >= policy.approval_above {"),
    ("daily cap inclusive", G, ".is_none_or(|total| total > policy.daily_max);", ".is_none_or(|total| total >= policy.daily_max);"),
    ("pending limit", G, "if state.pending_count >= MAX_PENDING {", "if state.pending_count > MAX_PENDING {"),
    ("balance before paying", G, "if host.self_balance() < payload.amount {", "if false {", 0),
    ("failed transfer is a refusal", G, "        Err(Error::TransferFailed) => refuse(logger, &payload, RefusalReason::TransferFailed),\n", ""),
    # the registry, as the guard asks it
    ("registry checked at request", G, "            if let Some(reason) = refusal_of(check) {\n                return refuse(logger, &payload, reason);\n            }", "            let _ = check;"),
    ("unknown agent refuses", G, "PayeeCheck::NotRegistered => Some(RefusalReason::PayeeNotRegistered),", "PayeeCheck::NotRegistered => None,"),
    ("revoked refuses", G, "PayeeCheck::Revoked => Some(RefusalReason::PayeeRevoked),", "PayeeCheck::Revoked => None,"),
    ("no wallet refuses", G, "PayeeCheck::NoWallet => Some(RefusalReason::PayeeHasNoWallet),", "PayeeCheck::NoWallet => None,"),
    ("other wallet refuses", G, "PayeeCheck::NotAgentWallet => Some(RefusalReason::PayToNotAgentWallet),", "PayeeCheck::NotAgentWallet => None,"),
    ("wrong agent refuses", G, "PayeeCheck::WrongAgent => Some(RefusalReason::RegistryWrongAgent),", "PayeeCheck::WrongAgent => None,"),
    ("-7200 means not registered", G, "if reason == REGISTRY_AGENT_NOT_FOUND =>", "if false =>"),
    ("status checked", RV, "if view.status != AgentStatus::Active {", "if false {"),
    ("wallet compared", RV, "Some(wallet) if wallet != *pay_to => PayeeCheck::NotAgentWallet,", "Some(_wallet) if false => PayeeCheck::NotAgentWallet,"),
    ("answer is for the agent asked", RV, "if view.token_id != asked {", "if false {"),
    ("no trailing bytes", RV, "if cursor.offset != bytes.len() {", "if false {"),
    ("spec form read", RV, "let view = if bytes.first() == Some(&8) {", "let view = if false {"),
    ("token id length is 8", RV, "if u8::deserial(source)? != 8 {", "if u8::deserial(source)? == 0 {"),
    # the window
    ("window rolls", G, "index <= current && current - index < WINDOW_SLOTS", "index <= current && current - index <= WINDOW_SLOTS"),
    ("window counts earlier slots", G, ".filter(|s| in_window(s.index, current))", ".filter(|s| s.index == current)"),
    ("spending recorded", G, "    host.state_mut()\n        .record_spend(current, payload.amount, mode)?;\n", ""),
    ("approved kept out of the window", G, "PayMode::Approved => &mut slot.approved,", "PayMode::Approved => &mut slot.autonomous,"),
    # the approval
    ("caller is the approver", G, "if ctx.sender() != Address::Account(approver) {", "if false {"),
    ("payload compared", G, "if stored != payload {", "if false {"),
    ("expired at expires_at", G, "if now >= payload.expires_at {", "if now > payload.expires_at {"),
    ("paused holds approvals", G, "    if host.state().paused {\n        return Err(Error::Paused);", "    if false {\n        return Err(Error::Paused);"),
    ("policy re-checked at approval", G, "let refusal = if let Some(reason) = policy_refusal(host.state(), &payload) {", "let refusal = if let Some(reason) = None::<RefusalReason> {"),
    ("registry asked again at approval", G, "            Ok(check) => refusal_of(check),", "            Ok(_) => None,"),
    ("silent registry keeps the entry", G, "            Err(_) => return Err(Error::RegistryUnavailable),", "            Err(r) => Some(r),"),
    ("approval balance waits", G, "if host.self_balance() < payload.amount {", "if false {", 1),
    ("approval is single use", G, "    remove_pending(host, request_id);\n    send(", "    send("),
    # owner and approver calls
    ("reject by owner or approver", G, "Address::Account(a) if a == host.state().owner || a == host.state().approver => a,", "Address::Account(a) => a,"),
    ("setPaused is the owner's", G, "if ctx.sender() != Address::Account(host.state().owner) {", "if false {", 0),
    ("withdraw is the owner's", G, "if ctx.sender() != Address::Account(host.state().owner) {", "if false {", 1),
    ("withdraw within balance", G, "if host.self_balance() < p.amount {", "if false {"),
    ("setPolicy is the owner's", G, "if ctx.sender() != Address::Account(host.state().owner) {", "if false {", 2),
    ("setPolicy validates", G, "    if !policy.is_valid() {", "    if false {"),
    ("init validates the policy", G, "if !p.policy.is_valid() {", "if false {"),
    ("agent is not the owner", G, "if p.agent.is_alias(&ctx.init_origin()) || p.agent.is_alias(&p.approver) {", "if p.agent.is_alias(&p.approver) {"),
    ("agent is not the approver", G, "if p.agent.is_alias(&ctx.init_origin()) || p.agent.is_alias(&p.approver) {", "if p.agent.is_alias(&ctx.init_origin()) {"),
    ("threshold within the max", G, "&& self.approval_above <= self.per_payment_max", "&& true"),
    # the payload hash
    ("hash has its domain", G, "let mut bytes = Vec::from(PAYLOAD_DOMAIN);", "let mut bytes = Vec::new();"),
    ("hash binds the guard", G, "    bytes.extend_from_slice(&to_bytes(guard));\n", ""),
    ("hash binds the payload", G, "    bytes.extend_from_slice(&to_bytes(payload));\n", ""),
    # 20 Nov: roles change, limits stay
    ("setAgent is the owner's", G, "if ctx.sender() != Address::Account(host.state().owner) {", "if false {", 3),
    ("setApprover is the owner's", G, "if ctx.sender() != Address::Account(host.state().owner) {", "if false {", 4),
    ("setRegistry is the owner's", G, "if ctx.sender() != Address::Account(host.state().owner) {", "if false {", 5),
    ("new agent is not the owner", G, "if agent.is_alias(&host.state().owner) || agent.is_alias(&host.state().approver) {", "if agent.is_alias(&host.state().approver) {"),
    ("new agent is not the approver", G, "if agent.is_alias(&host.state().owner) || agent.is_alias(&host.state().approver) {", "if agent.is_alias(&host.state().owner) {"),
    ("new approver is not the agent", G, "if approver.is_alias(&host.state().agent) {", "if false {"),
    # 21 Nov: aliases. Each puts the exact comparison back.
    ("agent pays itself at an alias", G, "} else if payload.pay_to.is_alias(&state.agent) {", "} else if payload.pay_to == state.agent {"),
    ("agent is the owner at an alias", G, "if p.agent.is_alias(&ctx.init_origin()) ||", "if p.agent == ctx.init_origin() ||"),
    ("agent is the approver at an alias", G, "|| p.agent.is_alias(&p.approver) {", "|| p.agent == p.approver {"),
    ("new agent is the owner at an alias", G, "if agent.is_alias(&host.state().owner) ||", "if agent == host.state().owner ||"),
    ("new agent is the approver at an alias", G, "|| agent.is_alias(&host.state().approver) {", "|| agent == host.state().approver {"),
    ("new approver is the agent at an alias", G, "if approver.is_alias(&host.state().agent) {", "if approver == host.state().agent {"),
    ("setAgent sets", G, "host.state_mut().agent = agent;", "let _ = agent;"),
    ("setApprover sets", G, "host.state_mut().approver = approver;", "let _ = approver;"),
    ("setRegistry sets", G, "host.state_mut().registry = registry;", "let _ = registry;"),
    ("setAgent cancels what waits", G, "    cancel_all(host, logger, CancelReason::AgentChanged)\n", "    Ok(())\n"),
    ("setRegistry cancels what waits", G, "    cancel_all(host, logger, CancelReason::RegistryChanged)\n", "    Ok(())\n"),
    ("setApprover keeps what waits", G, "    logger.log(&GuardEvent::ApproverSet { approver })?;\n    Ok(())", "    logger.log(&GuardEvent::ApproverSet { approver })?;\n    cancel_all(host, logger, CancelReason::AgentChanged)"),
    ("cancellations recorded", G, "        logger.log(&GuardEvent::Cancelled { request_id, reason })?;\n", ""),
    ("pause recorded", G, "    logger.log(&GuardEvent::PausedSet { paused })?;\n", ""),
    # pruning
    ("prune at expires_at", G, "expired_at.is_none_or(|now| now >= e.payload.expires_at)", "expired_at.is_none_or(|now| now > e.payload.expires_at)"),
    ("prune only the expired", G, ".filter(|(_, e)| expired_at.is_none_or(|now| now >= e.payload.expires_at))", ".filter(|_| true)"),
    ("prune records", G, "        logger.log(&GuardEvent::Expired { request_id })?;\n    }\n    Ok(ids.len() as u32)", "    }\n    Ok(ids.len() as u32)"),
    ("prune counts", G, "Ok(ids.len() as u32)", "Ok(0)"),
    ("full queue prunes first", G, "        if host.state().pending_count >= MAX_PENDING {\n            sweep_expired(host, logger, now)?;\n        }\n", ""),
    ("held ids in numeric order", G, "    ids.sort_unstable();\n", ""),
    ("init records its configuration", G, "    logger.log(&initialized)?;\n", ""),
    # the schema
    ("events in the schema", G, '    event = "GuardEvent",\n', ""),
]


def apply(text, old, new, nth, name):
    count = text.count(old)
    if nth is None:
        assert count == 1, f"{name}: pattern found {count} times"
        return text.replace(old, new)
    assert count > nth, f"{name}: pattern found {count} times, wanted occurrence {nth}"
    at = -1
    for _ in range(nth + 1):
        at = text.index(old, at + 1)
    return text[:at] + new + text[at + len(old):]


files = sorted({m[1] for m in MUTANTS})
originals = {f: (repo / f).read_text() for f in files}
for f, text in originals.items():
    (backups / f.replace("/", "__")).write_text(text)
survived = []
r = subprocess.run(RUN, cwd=repo, capture_output=True, text=True)
assert r.returncode == 0, f"the tests fail before any mutant:\n{r.stdout[-2000:]}{r.stderr[-2000:]}"
try:
    for m in MUTANTS:
        name, file, old, new = m[:4]
        nth = m[4] if len(m) > 4 else None
        if only and only not in name:
            continue
        (repo / file).write_text(apply(originals[file], old, new, nth, name))
        r = subprocess.run(RUN, cwd=repo, capture_output=True, text=True)
        (repo / file).write_text(originals[file])
        failed = [l.split()[1] for l in r.stdout.splitlines() if l.startswith("test ") and l.endswith("FAILED")]
        if "could not compile" in r.stderr:
            print(f"NO BUILD {name}", flush=True)
            survived.append(f"{name} (no build)")
            continue
        caught = r.returncode != 0
        detail = ", ".join(failed[:3]) + (f" (+{len(failed) - 3})" if len(failed) > 3 else "")
        if not failed:
            detail = (r.stderr.strip().splitlines() or ["?"])[-1]
        print(f"{'caught  ' if caught else 'SURVIVED'} {name}: {detail}", flush=True)
        if not caught:
            survived.append(name)
finally:
    for f, text in originals.items():
        (repo / f).write_text(text)
print(f"{len(MUTANTS)} mutants; survived:", survived or "none")
