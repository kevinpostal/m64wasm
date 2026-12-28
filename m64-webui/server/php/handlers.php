<?php

function PrepareDB(callable $openDatabase) {
	print 'preparing database'."\n";
	$sql = '
	CREATE TABLE IF NOT EXISTS savestates (
		ID INTEGER PRIMARY KEY AUTOINCREMENT,
		Name TEXT,
		Date TEXT,
		Data BLOB)' ;
	$handle = $openDatabase();
	$query = $handle->query($sql);
	if ($query) {
		print "database prepared\n";
	} else {
		print "error\n";
	}
	$handle->close();
}

function GetSaveStates(callable $openDatabase) {
	$handle = $openDatabase();
	$query = $handle->query('select ID,Name,Date from savestates');
	$data = array();
	while ($row = $query->fetchArray(SQLITE3_ASSOC)) {
		$date = preg_replace('/ /', 'T', $row['Date']);
		$data[] = array('ID' => $row['ID'], 'Name' => $row['Name'], 'Date' => $date);
	}
	print json_encode($data);
	$handle->close();
}

function LoadSaveState($encodedName, callable $openDatabase) {
	$handle = $openDatabase();
	$name = urldecode($encodedName);
	$query = $handle->prepare('SELECT Data FROM savestates WHERE name=? limit 1');
	$query->bindValue(1, $name, SQLITE3_TEXT);
	$result = $query->execute();
	$data = $result->fetchArray(SQLITE3_ASSOC);
	header('Content-Type: application/octet-stream');
	print $data['Data'];
	$handle->close();
}

function SendSaveState(array $request, string $body, callable $openDatabase) {
	$handle = $openDatabase();
	$name = urldecode($request['name']);
	$query = $handle->prepare('SELECT COUNT(*) FROM savestates WHERE name = ?');
	$query->bindValue(1, $name, SQLITE3_TEXT);
	$result = $query->execute();
	$count = $result->fetchArray(SQLITE3_ASSOC)['COUNT(*)'];
	// Never buffer a live upload until authentication and the lookup have succeeded.
	if (!empty($request['readInput'])) {
		$body = file_get_contents('php://input');
	}
	$handle->close();
	$handle = $openDatabase();
	if ($count == 0) {
		$query = $handle->prepare("INSERT INTO savestates (Name,Date,Data) VALUES(?,datetime('now'),?)");
		$query->bindValue(1, $name, SQLITE3_TEXT);
		$query->bindValue(2, $body, SQLITE3_BLOB);
	} else {
		$query = $handle->prepare("UPDATE savestates SET Data=?,Date=datetime('now') WHERE Name=?");
		$query->bindValue(1, $body, SQLITE3_BLOB);
		$query->bindValue(2, $name, SQLITE3_TEXT);
	}
	$query->execute();
	$handle->close();
	// The legacy response indicates preparation, not whether execute() succeeded.
	print '"Success"';
}

function dispatchSaveRequest(array $request, string $body, string $passwordHash, callable $openDatabase): void {
	$baseurl = $request['baseurl'];
	// IIS can include the query string in REQUEST_URI.
	$request_uri = preg_replace('/\?.+/i', '', $request['uri']);
	if ($request_uri == $baseurl.'/api/GetTest') {
		print json_encode(array('message' => 'API Working'));
	} elseif ($request_uri == $baseurl.'/api/Login' && isset($request['password'])) {
		if (password_verify($request['password'], $passwordHash)) {
			print 'Success';
		} else {
			print 'Wrong Password';
		}
	} elseif ($request_uri == $baseurl.'/api/GetSaveStates' && isset($request['password'])) {
		header('Content-Type: application/json; charset=utf-8');
		if (password_verify($request['password'], $passwordHash)) {
			GetSaveStates($openDatabase);
		}
	} elseif ($request_uri == $baseurl.'/api/SendStaveState' && isset($request['password']) && isset($request['name'])) {
		if (password_verify($request['password'], $passwordHash)) {
			SendSaveState($request, $body, $openDatabase);
		}
	} elseif ($request_uri == $baseurl.'/api/LoadStaveState' && isset($request['password']) && isset($request['name'])) {
		if (password_verify($request['password'], $passwordHash)) {
			LoadSaveState($request['name'], $openDatabase);
		}
	} else {
		http_response_code(404);
		print 'Cannot GET '.$request['uri'];
	}
}
