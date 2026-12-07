#!/usr/bin/env python3
"""Open TCP 80 and 443 to the internet in the Oracle Cloud Security List of
the subnet the server is in. Run by GitHub Actions only when the site cannot
be reached and the OCI_* API-key secrets are set.

Inputs (environment): OCI_USER_OCID, OCI_TENANCY_OCID, OCI_FINGERPRINT,
OCI_PRIVATE_KEY (PEM text), INSTANCE_ID, COMPARTMENT_ID, OCI_REGION.
It adds rules only (it never removes or changes existing ones) and prints
no OCIDs, keys or addresses, because the workflow log is public.
"""
import os
import sys

PORTS = (80, 443)
ANYWHERE = "0.0.0.0/0"


def covers(rule, port, egress_open=False):
    """True if an ingress rule really lets TCP `port` in from anywhere.

    A rule that limits the *source* port (a common console mix-up: the port
    typed into "Source Port Range") does not admit browsers, and a stateless
    rule only works if an egress rule lets the replies out."""
    if getattr(rule, "source", None) != ANYWHERE:
        return False
    if getattr(rule, "is_stateless", False) and not egress_open:
        return False
    proto = str(getattr(rule, "protocol", ""))
    if proto == "all":
        return True
    if proto != "6":  # 6 = TCP
        return False
    tcp = getattr(rule, "tcp_options", None)
    if tcp is None:
        return True  # all TCP ports
    if getattr(tcp, "source_port_range", None) is not None:
        return False
    rng = getattr(tcp, "destination_port_range", None)
    return rng is None or rng.min <= port <= rng.max


def describe(rule):
    """A rule in words, without any IDs (the log is public)."""
    tcp = getattr(rule, "tcp_options", None)
    fmt = lambda r: "any" if r is None else (str(r.min) if r.min == r.max else f"{r.min}-{r.max}")
    ports = "" if tcp is None else f" source port {fmt(tcp.source_port_range)}, destination port {fmt(tcp.destination_port_range)}"
    proto = {"6": "TCP", "17": "UDP", "1": "ICMP", "all": "all protocols"}.get(str(rule.protocol), str(rule.protocol))
    kind = "stateless" if rule.is_stateless else "stateful"
    return f"{kind} {proto} from {rule.source}{ports}"


def egress_allows_all(lists):
    return any(getattr(r, "destination", None) == ANYWHERE and str(r.protocol) in ("all", "6") and getattr(r, "tcp_options", None) is None
               for sl in lists for r in sl.egress_security_rules)


def main():
    try:
        import oci
    except ImportError:
        print("The Oracle SDK is missing (pip install oci).", file=sys.stderr)
        return 2

    config = {
        "user": os.environ["OCI_USER_OCID"].strip(),
        "tenancy": os.environ["OCI_TENANCY_OCID"].strip(),
        "fingerprint": os.environ["OCI_FINGERPRINT"].strip(),
        "key_content": os.environ["OCI_PRIVATE_KEY"].replace("\r", "").strip() + "\n",
        "region": os.environ["OCI_REGION"].strip(),
    }
    try:
        oci.config.validate_config(config)
    except Exception as err:  # noqa: BLE001 - message names the bad field only
        print(f"OCI settings are invalid: {type(err).__name__}", file=sys.stderr)
        return 1

    compute = oci.core.ComputeClient(config)
    network = oci.core.VirtualNetworkClient(config)
    try:
        attachments = compute.list_vnic_attachments(
            compartment_id=os.environ["COMPARTMENT_ID"], instance_id=os.environ["INSTANCE_ID"]
        ).data
        subnet_ids = {network.get_vnic(a.vnic_id).data.subnet_id for a in attachments if a.lifecycle_state == "ATTACHED"}
        if not subnet_ids:
            print("No network card is attached to the server.", file=sys.stderr)
            return 1
        for subnet_id in subnet_ids:
            subnet = network.get_subnet(subnet_id).data
            lists = [network.get_security_list(i).data for i in subnet.security_list_ids]
            if not lists:
                print("The server's subnet has no Security List.", file=sys.stderr)
                return 1
            egress = egress_allows_all(lists)
            for sl in lists:
                for r in sl.ingress_security_rules:
                    if str(r.protocol) in ("6", "all"):
                        print("  existing rule: " + describe(r))
            missing = [p for p in PORTS if not any(covers(r, p, egress) for sl in lists for r in sl.ingress_security_rules)]
            if not missing:
                print("Security List already allows TCP 80 and 443 from the internet.")
                continue
            target = lists[0]
            new_rules = list(target.ingress_security_rules) + [
                oci.core.models.IngressSecurityRule(
                    protocol="6", source=ANYWHERE, source_type="CIDR_BLOCK", is_stateless=False,
                    description=f"Website (TCP {p}), added by the deploy workflow",
                    tcp_options=oci.core.models.TcpOptions(
                        destination_port_range=oci.core.models.PortRange(min=p, max=p)
                    ),
                )
                for p in missing
            ]
            network.update_security_list(
                target.id,
                oci.core.models.UpdateSecurityListDetails(ingress_security_rules=new_rules),
                if_match=network.get_security_list(target.id).headers.get("etag"),
            )
            print("Added Security List ingress rules for TCP " + " and ".join(map(str, missing)) + " from 0.0.0.0/0.")
    except oci.exceptions.ServiceError as err:
        hint = {
            401: "the API key, fingerprint, user or tenancy is wrong",
            404: "the API user may not see the server's network: it needs a policy such as "
                 "'Allow group <group> to manage virtual-network-family in tenancy' "
                 "and 'Allow group <group> to read instance-family in tenancy'",
        }.get(err.status, err.code)
        print(f"Oracle API refused the request ({err.status}): {hint}.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
