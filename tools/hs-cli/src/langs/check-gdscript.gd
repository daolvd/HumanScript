extends SceneTree


func _initialize() -> void:
	var failed := false
	for source in OS.get_cmdline_user_args():
		if ResourceLoader.load(source, "Script") == null:
			printerr("Could not load ", source)
			failed = true
	quit(1 if failed else 0)
