<?php

// Run only against the collector's private copy, never the deployment database.
[, $case, $report] = $argv;
$server = getcwd().'/m64-webui/server/php';
if (realpath($server) === realpath(__DIR__.'/../../server/php')) {
	throw new RuntimeException('The PHP unit tests require a scratch server directory');
}

function sourceSites($text) {
	$functions = [];
	$conditions = [];
	$declaration = false;
	foreach (token_get_all($text, TOKEN_PARSE) as $token) {
		if ($token === '?') {
			throw new RuntimeException('Unsupported ternary or nullable type');
		}
		if (!is_array($token)) {
			continue;
		}
		[$type, $value, $line] = $token;
		if ($type === T_FUNCTION) {
			$declaration = true;
		} elseif ($declaration && $type === T_STRING) {
			$functions[$value] = $line;
			$declaration = false;
		} elseif (in_array($type, [T_IF, T_ELSEIF, T_WHILE, T_BOOLEAN_AND, T_BOOLEAN_OR], true)) {
			$conditions[] = $line;
		} elseif (in_array($type, [T_FN, T_FOR, T_FOREACH, T_DO, T_MATCH, T_SWITCH, T_CATCH,
				T_COALESCE, T_COALESCE_EQUAL, T_NULLSAFE_OBJECT_OPERATOR, T_LOGICAL_AND, T_LOGICAL_OR], true)) {
			throw new RuntimeException('Unsupported coverage site: '.token_name($type));
		}
	}
	return ['functions' => $functions, 'conditions' => $conditions];
}

register_shutdown_function(function () use ($report, $case) {
	$raw = [];
	$prefix = getcwd().'/';
	foreach (xdebug_get_code_coverage() as $file => $coverage) {
		if (str_starts_with($file, $prefix)) {
			$text = file_get_contents($file);
			$raw[substr($file, strlen($prefix))] = [
				'sha256' => hash('sha256', $text), 'sites' => sourceSites($text), 'coverage' => $coverage,
			];
		}
	}
	file_put_contents($report, json_encode(['case' => $case, 'php' => PHP_VERSION,
		'xdebug' => phpversion('xdebug'), 'files' => $raw], JSON_THROW_ON_ERROR));
});

set_error_handler(function ($severity, $message, $file, $line) {
	throw new ErrorException($message, 0, $severity, $file, $line);
});
xdebug_start_code_coverage(XDEBUG_CC_UNUSED | XDEBUG_CC_DEAD_CODE | XDEBUG_CC_BRANCH_CHECK);
if ($case === 'control') {
	require 'm64-webui/test/php/control.php';
	exit;
}
require __DIR__.'/saves.php';
if ($case === 'missing') {
	// Some PHP distributions statically link SQLite even under -n.
	function extension_loaded($name) {
		expectSame('sqlite3', $name, 'required extension');
		return false;
	}
}
$_GET = [];
$_SERVER['REQUEST_URI'] = '/api/GetTest?probe=1';
if ($case === 'existing') {
	$_SERVER['REQUEST_URI'] = '/api/Login?password=wrong';
	$_GET = ['password' => 'wrong'];
}
ob_start();
require $server.'/index.php';
if ($case === 'first') {
	testSaves();
}
