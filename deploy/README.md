# Service control on the server

The Services panel on the Advanced page uses a root-owned helper
(`enrgdaq-svc`) to show and start/stop/restart a fixed list of systemd units.
The panel user (`daq`) may run only that helper through sudo.

## Install

On the server, from a checkout of this repository, as a user with sudo:

```
sudo deploy/install-service-control.sh
```

This installs the helper and the sudoers rule, sets
`ENRGDAQ_SERVICE_HELPER` for `enrgdaq-control.service` through a systemd
drop-in, and checks that `daq` can read the status of every listed unit.
Then deploy the panel code and restart it:

```
sudo systemctl --user -M daq@.host restart enrgdaq-control.service
```

Other commands:

```
sudo deploy/install-service-control.sh --verify      # run the checks again
sudo deploy/install-service-control.sh --uninstall   # remove helper, rule, drop-in
```

Use `--panel-user` / `--panel-unit` if the panel runs under another account
or unit name.

## Changing the list of services

Edit `UNITS` and `ORDER` at the top of `deploy/enrgdaq-svc` and run the
install script again. The list lives in the root-owned copy at
`/usr/local/sbin/enrgdaq-svc`, so the panel cannot widen it by itself.
