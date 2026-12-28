<?php

// CLI has no web request or header list. Replace only those SAPI boundaries.
function filter_input($type, $key) {
	expectSame(INPUT_GET, $type, 'query parameter source');
	return $_GET[$key] ?? null;
}

function header($value) {
	$GLOBALS['sentHeaders'][] = $value;
}

function expectSame($expected, $actual, $case) {
	if ($expected !== $actual) {
		throw new RuntimeException($case.': expected '.var_export($expected, true).', got '.var_export($actual, true));
	}
}

// Keep one real in-memory database across the endpoint's open/close boundaries.
class MemorySaves extends SQLite3 {
	public int $closes = 0;

	public function close(): bool {
		++$this->closes;
		return true;
	}
}

function outputOf(callable $run) {
	ob_start();
	try {
		$run();
		return ob_get_contents();
	} finally {
		ob_end_clean();
	}
}

function testSaves() {
	$db = new MemorySaves(':memory:');
	$open = fn() => $db;
	$hash = password_hash('allowed', PASSWORD_BCRYPT, ['cost' => 4]);
	$listHeader = ['Content-Type: application/json; charset=utf-8'];
	$loadHeader = ['Content-Type: application/octet-stream'];
	$credentials = ['password' => 'allowed'];
	$named = $credentials + ['name' => 'Game+%23%27'];
	$bad = ['password' => 'wrong', 'name' => 'Game+%23%27'];

	$check = function ($route, $params, $expected, $headers = [], $body = '', $status = 200, $closes = 0)
			use ($db, $open, $hash) {
		$GLOBALS['sentHeaders'] = [];
		http_response_code(200);
		$before = $db->closes;
		$request = ['baseurl' => '/games', 'uri' => '/games/api/'.$route] + $params;
		$response = outputOf(fn() => dispatchSaveRequest($request, $body, $hash, $open));
		expectSame($expected, $response, $route.' body');
		expectSame($headers, $GLOBALS['sentHeaders'], $route.' headers');
		expectSame($status, http_response_code(), $route.' status');
		expectSame($closes, $db->closes - $before, $route.' closed connections');
	};

	$check('GetTest?probe=1', [], '{"message":"API Working"}');
	$check('Login', $credentials, 'Success');
	$check('Login?password=wrong', $bad, 'Wrong Password');
	$check('GetSaveStates', $bad, '', $listHeader);
	$check('LoadStaveState', $bad, '');
	$check('SendStaveState', $bad, '', body: 'denied');
	foreach (['Login', 'GetSaveStates', 'SendStaveState', 'LoadStaveState', 'Unknown?x=1'] as $route) {
		$check($route, [], 'Cannot GET /games/api/'.$route, status: 404);
	}
	foreach (['SendStaveState', 'LoadStaveState'] as $route) {
		$check($route, $credentials, 'Cannot GET /games/api/'.$route, status: 404);
	}

	expectSame("preparing database\ndatabase prepared\n", outputOf(fn() => PrepareDB($open)), 'create schema');
	expectSame(1, $db->closes, 'schema connection closed');
	$check('GetSaveStates', $credentials, '[]', $listHeader, closes: 1);
	$check('SendStaveState?name=Game', $named, '"Success"', body: "\x00\xffA", closes: 2);
	expectSame(['ID' => 1, 'Name' => "Game #'", 'kind' => 'blob', 'Data' => "\x00\xffA"],
		$db->querySingle('SELECT ID,Name,typeof(Data) AS kind,Data FROM savestates', true), 'stored blob');
	$check('LoadStaveState', $named, "\x00\xffA", $loadHeader, closes: 1);
	$db->exec("UPDATE savestates SET Date='2001-02-03 04:05:06'");
	$check('GetSaveStates', $credentials, '[{"ID":1,"Name":"Game #\'","Date":"2001-02-03T04:05:06"}]', $listHeader, closes: 1);
	$check('SendStaveState', $named, '"Success"', body: "B\x00\xfe", closes: 2);
	expectSame(1, $db->querySingle('SELECT COUNT(*) FROM savestates'), 'update in place');
	$check('LoadStaveState', $named, "B\x00\xfe", $loadHeader, closes: 1);
	// php://input is empty under CLI; the live reader must replace the supplied body.
	$check('SendStaveState', $named + ['readInput' => true], '"Success"', body: 'not live input', closes: 2);
	$check('LoadStaveState', $named, '', $loadHeader, closes: 1);

	$warnings = [];
	set_error_handler(function ($severity, $message) use (&$warnings) {
		$warnings[] = [$severity, $message];
		return true;
	});
	try {
		$check('LoadStaveState', $credentials + ['name' => 'absent'], '', $loadHeader, closes: 1);
		expectSame([[E_WARNING, 'Trying to access array offset on false']], $warnings, 'missing save');

		// A failed prepare cannot reach the response: binding on false raises Error.
		$warnings = [];
		$db->setAuthorizer(fn($op) => $op === SQLite3::UPDATE ? SQLite3::DENY : SQLite3::OK);
		try {
			$check('SendStaveState', $named, '', body: 'rejected');
			throw new RuntimeException('Expected a failed prepare');
		} catch (Error $error) {
			expectSame('Call to a member function bindValue() on false', $error->getMessage(), 'prepare failure');
		}
		$db->setAuthorizer(null);
		expectSame([[E_WARNING, 'SQLite3::prepare(): Unable to prepare statement: not authorized']], $warnings, 'SQL denied');

		// A failed execute leaves the prepared statement truthy. Preserve the legacy
		// response rather than changing the wire protocol in a coverage refactor.
		$warnings = [];
		$db->exec("CREATE TRIGGER reject BEFORE UPDATE ON savestates BEGIN SELECT RAISE(ABORT, 'blocked'); END");
		$check('SendStaveState', $named, '"Success"', body: 'rejected', closes: 2);
		expectSame([[E_WARNING, 'SQLite3Stmt::execute(): Unable to execute statement: blocked']], $warnings, 'write error');
		$check('LoadStaveState', $named, '', $loadHeader, closes: 1);
	} finally {
		restore_error_handler();
	}

	$failed = new class(':memory:') extends MemorySaves {
		public function query($query): SQLite3Result|false { return false; }
	};
	expectSame("preparing database\nerror\n", outputOf(fn() => PrepareDB(fn() => $failed)), 'schema error');
	expectSame(1, $failed->closes, 'failed schema connection closed');
}
