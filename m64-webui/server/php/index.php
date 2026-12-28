<?php
# insert base url here (without trailing slash), for example /Home/n64wasm
$baseurl = '';
$passwordhash = 'BCRYPT_PASSWORD_HASH';

if (!extension_loaded('sqlite3')) {
	die('sqlite3 extension missing');
}

require_once __DIR__.'/handlers.php';

function openSaveDatabase() {
	return new SQLite3(__DIR__.'/n64db.sqlite');
}

if (!file_exists(__DIR__.'/n64db.sqlite')) {
	PrepareDB('openSaveDatabase');
}

$request = [
	'baseurl' => $baseurl,
	'uri' => $_SERVER['REQUEST_URI'],
	'password' => filter_input(INPUT_GET, 'password'),
	'name' => filter_input(INPUT_GET, 'name'),
	'readInput' => true,
];
dispatchSaveRequest($request, '', $passwordhash, 'openSaveDatabase');
