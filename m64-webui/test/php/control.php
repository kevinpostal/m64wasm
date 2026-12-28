<?php

function choose($enabled) {
	if ($enabled) {
		return 'on';
	}
	return 'off';
}

function uncalled() {
	return 'unused';
}

print choose(true);
